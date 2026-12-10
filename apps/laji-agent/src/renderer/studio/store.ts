/**
 * 创造模式 · 界面状态（纯数据，无 React）。
 *
 * 只存**偏好**：当前是哪个工作台、哪一页、草稿、参数、技能开关、用户自建的 spec。
 * 不存任务与产物 —— 那些的唯一事实来源是宿主的 run 列表（`props.runs`）与工作区文件，
 * 工作台自己记一份一定会和真实状态漂移。
 *
 * 订阅用 `useSyncExternalStore` 的形状（subscribe / getSnapshot），所以侧栏与会话页能共享
 * 同一份状态，而不用把状态一路 prop drill 到 Sidebar 的既有 props 契约里。
 */

import type { StudioParam, StudioSkill, StudioSpec } from "./specs";
import { builtinSpecs } from "./specs";
import {
  assignThreadIds,
  groupThreads,
  jobsOfThread as jobsOfThreadIn,
  threadOf,
  type StudioThread,
} from "./threads";

const KEY = "laji.studio.ui.v1";
/** 分镜表当前代数，见 StudioState.shotsSchema。 */
const SHOTS_SCHEMA = 2;

export type StudioTopView = "create" | "explore" | "canvas" | "tools" | "assets" | "chat" | "tpl";

/** 短剧工作室是侧栏一个固定菜单，短剧是它里面的一份——所以短剧不是 spec，是这个列表。 */
export const DRAMA_SPEC_ID = "video-studio";

export interface StudioEpisode {
  id: string;
  name: string;
  createdAt: number;
}

export interface StudioDrama {
  id: string;
  name: string;
  createdAt: number;
  /** 这一部下面有哪几集。第一集的 id 就是短剧自己的 id，老数据不用迁。 */
  episodes?: readonly StudioEpisode[];
  /** 题材（选题库名）。存在剧上而不是组件里：切集、重开都不能丢。 */
  genre?: string;
  /** 风格（风格库名），同上。 */
  style?: string;
  /** 用户自己选的封面（工作区相对路径）。没设时首页按本集镜头首帧推。 */
  cover?: string;
  /** 置顶时间戳。有值就排在最前，越新越靠前。 */
  pinned?: number;
}

export interface StudioState {
  /** 当前工作台 id；不存在时回落到第一个内置模板。 */
  activeId: string;
  /** 当前页 id；不存在时回落到该工作台第一页。 */
  pageId: string;
  /** 用户自建的工作台（模板可复制一份改）。 */
  custom: readonly StudioSpec[];
  /** `${specId}:${pageId}` → 输入框草稿。 */
  draft: Record<string, string>;
  /**
   * `${specId}:${pageId}` → 这一集的剧本正文。
   *
   * 跟 draft 分开存：draft 是「发给 AI 的那一句话」，正文是整集剧本。
   * 以前共用一份，于是在创作框里写一句要求，剧本屏就当成正文展开体检。
   */
  scripts: Record<string, string>;
  /** `${specId}:${pageId}` → 参数值。 */
  params: Record<string, Record<string, string>>;
  /** `${specId}:${pageId}` → 技能开关。 */
  skills: Record<string, Record<string, boolean>>;
  /** 关闭后不再把工作台设定追加到每一轮；默认开。 */
  carry: Record<string, boolean>;
  /** 原型一级视图：创作 / 探索 / 画布 / AI 工具 / 资产和主体 / 会话 / 模板页 */
  topView?: StudioTopView;
  /** 当前选中的模板 key（replica / story / commerce / detail / film） */
  activeTpl?: string;
  /** 已进到某一部短剧的详情：回到首页/换菜单就置 false。 */
  dramaOpen?: boolean;
  /** 输入卡左下角生成模式 */
  genMode?: string;
  /** 创作设置：画面比例 */
  ratio?: string;
  /** 创作设置：分辨率 */
  resolution?: string;
  /** 创作设置：帧率（24 / 30）。短剧设置里选了就得真的发下去。 */
  fps?: number;
  /** 创作设置：出片档位。草稿 4 步、定稿 8 步；采样分辨率不跟档位，由「视频优化」单独决定。 */
  quality?: "draft" | "final";
  /** 创作设置：参考怎么用（全能参考 / 首帧 / 尾帧 / 风格参考）。 */
  refMode?: string;
  /** 创作设置：视频时长（秒） */
  durationSec?: number;
  /** 创作设置：视频模型。云端模型名，或本机 MLX 的模型短名。 */
  videoModel?: string;
  /** 创作设置：图片模型（出图模式用，和视频模型分开记）。 */
  imageModel?: string;
  /** 创作设置：单次生成数量 */
  genCount?: number;
  /** 底部精选分类 tab */
  feedTab?: string;
  /** 底部精选卡片网格是否展开 */
  feedOpen?: boolean;
  /** 画布节点：画布文档本身。产物只记工作区相对路径，真身在工作区文件里。 */
  canvasNodes?: readonly StudioCanvasNode[];
  /** 画布连线：谁把谁当上游。 */
  canvasEdges?: readonly StudioCanvasEdge[];
  /** 当前在编辑哪一份画布文档（`canvases` 里的 id）。空 = 还没落过盘。 */
  canvasId?: string;
  /** 保存下来的画布项目：资产页「我的画布」列这一堆。 */
  canvases?: readonly StudioCanvasDoc[];
  /** 当前编辑区的画布属于哪一类；缺省 free。 */
  canvasMode?: CanvasDocMode;
  /** off = 自由画布；drama 时记住它属于哪个 spec / 页面，落盘时跟着文档走。 */
  canvasSpecId?: string;
  canvasPageId?: string;
  /**
   * 直连生成的历史：即梦那边「一条对话就是一个任务」的等价物。
   *
   * 产物本身仍在工作区文件里，这里只记路径和参数，所以刷新/重启不会丢。
   */
  jobs?: readonly StudioJob[];
  /** 会话 id → 用户改过的名字。没改过的照旧显示最新一版的提示词。 */
  threadTitles?: Record<string, string>;
  /** 会话 id → 置顶时间戳。有值就排在最前，越新越靠前。 */
  threadPins?: Record<string, number>;
  /** 当前打开的是哪一条生成对话（侧栏「对话」点进来的那条）。空 = 创作页。 */
  openJobId?: string;
  /** 短剧工作室里的短剧：每部一份，草稿/分镜按 (video-studio, 它的 id) 记。 */
  dramas?: readonly StudioDrama[];
  /**
   * `${specId}:${pageId}` → 这一页的分镜表。
   *
   * 分镜是项目结构，「跑过多少次」是它下面的 take；以前直接拿生成记录当镜，
   * 于是失败和重试都会长出新镜、镜号跟着漂。
   */
  shots?: Record<string, readonly StudioShot[]>;
  /**
   * 分镜表的存储代数。
   * 1 = 早期那版「进页就把历史生成记录全当成镜头」，存下来的镜表里混着不同主题的试片。
   * 那种导入已下线，读到旧代数就整张镜表作废（对话和成片都还在，丢的只是镜表）。
   */
  shotsSchema?: number;
}

/** 一镜：剧本拆出来的一段可拍内容，多次生成只是它的多个 take。 */
export interface StudioShot {
  id: string;
  /** 镜号：展示用，增删后重算；不跟生成次数走。 */
  no: number;
  /** 这一镜要拍什么（喂给模型的主文本）。 */
  brief: string;
  /** 台词，可空。 */
  line?: string;
  /** 这一镜谁出场（拆镜时从剧本认出来）：决定挂哪几张定妆图，也决定这一镜算不算空镜。 */
  who?: string;
  /** ② 动作：一个动词短语，带起点和落点（「她停手，按住口袋」）。 */
  action?: string;
  /** ③ 表演细节：眼、下颌、手、呼吸、站姿里挑一两样。 */
  detail?: string;
  /** ⑥ 光与调色：光源 + 方向 + 调色方向。 */
  light?: string;
  /** ⑦ 环境音：物 + 动作（「抹布擦玻璃的细响」）。 */
  sound?: string;
  /** 景别：远/全/中/近/特写；空 = 没标。 */
  size?: string;
  /** 机位：平视 / 俯拍 / 仰拍 / 过肩；空 = 没标。 */
  angle?: string;
  /** 运镜：固定 / 推 / 拉 / 横移 / 摇 / 跟；空 = 没标。 */
  move?: string;
  /** 所属场景（按场分组用）。 */
  scene?: string;
  /** 计划时长（秒）。 */
  dur: number;
  /** 关键镜头：先试这些，稳了再批量。 */
  key?: boolean;
  /** 绑定的角色/场景参考（工作区相对路径）。 */
  refs?: string[];
  /** 首帧图（工作区相对路径）：给了就让这一镜从这张画面起拍，段与段之间不漂。 */
  firstRel?: string;
  /** 尾帧图（工作区相对路径）：最后一镜要收在哪张画面上。 */
  lastRel?: string;
  /** 结尾画面相对首帧变在哪：只用来出尾帧，不参与视频提示词。 */
  change?: string;
  /** 这一镜跑过的生成（job id，时间正序）。 */
  takes: string[];
  /** 选中的那一条 take；空 = 还没定。 */
  pick?: string;
}

/** 一次直连生成的记录：从对话里发起的那部分会出现在侧栏「对话」里，点开能回看参数和成品。 */
export interface StudioJob {
  id: string;
  /**
   * 属于哪条会话（threads.ts）：一次创作一条会话，同一会话里每跑一次是一条版本。
   * 新建记录时由提交入口决定（新创作 = 自己的 id，重跑 = 上一版的 threadId），
   * 老记录在 readJobs 里按内容+时间窗补上。
   */
  threadId: string;
  specId: string;
  pageId: string;
  prompt: string;
  /**
   * 是否属于「对话」：只有从对话输入卡发起的生成才进侧栏对话列表。
   * 短剧里的创作页 / 分镜页 / 画布发起的记录照样留着（产物和 take 要能回看），
   * 但那条创作线是分开的，不能混成一堆「对话」。
   * 省略 = 不属于对话，所以老记录自然从列表里退出去。
   */
  inChat?: boolean;
  /** 出图还是出片：图片没有时长，展示时不能写成 `0s`。省略当出片。 */
  kind?: "image" | "video";
  model: string;
  ratio: string;
  res: string;
  secs: number;
  createdAt: number;
  /** `interrupted`：上次窗口关掉时还在跑，重启后不会再自己接上。 */
  status: "running" | "done" | "failed" | "canceled" | "interrupted";
  /** 这一单用过的参考图（工作区相对路径）：切回这条对话时要摆回输入卡。 */
  refPaths?: string[];
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  /** 真正开跑的那一刻（主进程报「绘制中」的第一秒）：排队时间不算进去。 */
  startedAt?: number;
  /** 降级说明（显存不够退到 turbo 档这类）：只留档不上面，界面不露引擎实现细节。 */
  note?: string;
  /** 成片实际秒数：显存装不下时请求时长会被砍短，界面照这个显示。 */
  actualSecs?: number;
  error?: string;
}

/**
 * 画布文档的两种用途。
 *
 * free = 资产页「新建画布」的自由画布；drama = 某个短剧页面绑定的分镜画布。
 * 内核是同一套（节点 + 连线 + 生成），差别只在文档属于谁、节点挂不挂镜头，
 * 所以这里用字段区分，而不是再写一个画布引擎。
 */
export type CanvasDocMode = "free" | "drama";

/** 一份画过的画布。资产页能把它们再打开，所以节点和连线要整份留住。 */
export interface StudioCanvasDoc {
  id: string;
  name: string;
  /** 最后一次落盘时间，列表按它倒序。 */
  updatedAt: number;
  nodes: readonly StudioCanvasNode[];
  edges: readonly StudioCanvasEdge[];
  /** 缺省按 free（旧数据）。 */
  mode?: CanvasDocMode;
  /** mode = drama 时绑定的短剧 spec / 页面。 */
  specId?: string;
  pageId?: string;
}

/** 画布节点类型：左侧工具栏那一列，决定卡片的形状、尺寸和生成目标。 */
export type CanvasNodeKind = "text" | "image" | "video" | "audio" | "action";

export const CANVAS_KIND_LABEL: Record<CanvasNodeKind, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  audio: "音频",
  action: "动作控制",
};

/** 单个节点的生成参数：每个节点都是一次独立调用，所以参数跟着节点走而不是会话。 */
export interface StudioNodeParams {
  /** 模型名，直接透给 provider。 */
  model: string;
  /** 参考模式：全能参考 / 首帧 / 尾帧 / 风格参考。 */
  ref: string;
  /** 已选的参考素材（工作区相对路径，落在 `素材/`）。生成时按 `ref` 模式使用。 */
  refPaths: string[];
  /** 画幅比例，如 16:9。 */
  ratio: string;
  /** 分辨率：720p / 1080p / 480p。 */
  res: string;
  /** 时长（秒），只对视频/音频有意义。 */
  dur: number;
  /** 动态范围：标准 / HDR。 */
  dr: string;
  /** 一次生成几张/几段。 */
  n: number;
}

export const DEFAULT_NODE_PARAMS: StudioNodeParams = {
  model: "本地 · ComfyUI（H3 参考）",
  ref: "全能参考",
  refPaths: [],
  ratio: "16:9",
  res: "720p",
  dur: 5,
  dr: "标准",
  n: 1,
};

export interface StudioCanvasNode {
  id: string;
  /** 节点类型。缺省按 text 处理（旧数据）。 */
  kind: CanvasNodeKind;
  /** 节点内的话：这一格要生成什么。 */
  prompt: string;
  /** 生成参数；旧数据缺省时用 DEFAULT_NODE_PARAMS 补齐。 */
  params: StudioNodeParams;
  /** 画布坐标（节点左上角，相对画布原点）。 */
  x: number;
  y: number;
  status: "idle" | "running" | "done" | "failed";
  /** 产物在工作区的相对路径（`out.ok` 才会写）。 */
  relPath?: string;
  error?: string;
  /** 短剧画布专用：这一格对应哪一个分镜。有了它，产物才能回流成该镜的 take。 */
  shotId?: string;
}

export interface StudioCanvasEdge {
  from: string;
  to: string;
}

export function uiKey(specId: string, pageId: string): string {
  return `${specId}:${pageId}`;
}

function emptyState(): StudioState {
  const first = builtinSpecs()[0];
  return {
    activeId: first?.id ?? "",
    pageId: first?.pages[0]?.id ?? "",
    custom: [],
    draft: {},
    scripts: {},
    params: {},
    skills: {},
    carry: {},
  };
}

/** 参数字段逐个兜底：旧节点没有 params，别让整块画布因为一个 undefined 报错。 */
function readNodeParams(raw: unknown): StudioNodeParams {
  const o = (raw ?? {}) as Partial<StudioNodeParams>;
  return {
    model: typeof o.model === "string" && o.model !== "" ? o.model : DEFAULT_NODE_PARAMS.model,
    ref: typeof o.ref === "string" && o.ref !== "" ? o.ref : DEFAULT_NODE_PARAMS.ref,
    refPaths: Array.isArray(o.refPaths) ? o.refPaths.filter((p): p is string => typeof p === "string" && p !== "") : [],
    ratio: typeof o.ratio === "string" && o.ratio !== "" ? o.ratio : DEFAULT_NODE_PARAMS.ratio,
    res: typeof o.res === "string" && o.res !== "" ? o.res : DEFAULT_NODE_PARAMS.res,
    dur: Number.isFinite(o.dur) ? Number(o.dur) : DEFAULT_NODE_PARAMS.dur,
    dr: typeof o.dr === "string" && o.dr !== "" ? o.dr : DEFAULT_NODE_PARAMS.dr,
    n: Number.isFinite(o.n) ? Number(o.n) : DEFAULT_NODE_PARAMS.n,
  };
}

/** 从 localStorage 里把画布还原回来：节点/连线是用户的东西，丢了大半等于白画。 */
function readCanvas(o: Partial<StudioState>): Pick<StudioState, "canvasNodes" | "canvasEdges"> {
  const rawNodes = Array.isArray(o.canvasNodes) ? o.canvasNodes : [];
  const nodes: StudioCanvasNode[] = [];
  for (const n of rawNodes) {
    if (n === null || typeof n !== "object") continue;
    if (typeof n.id !== "string") continue;
    const kind: CanvasNodeKind =
      n.kind === "image" || n.kind === "video" || n.kind === "audio" || n.kind === "action" ? n.kind : "text";
    nodes.push({
      id: n.id,
      kind,
      prompt: typeof n.prompt === "string" ? n.prompt : "",
      x: Number.isFinite(n.x) ? n.x : 0,
      y: Number.isFinite(n.y) ? n.y : 0,
      status: n.status === "running" ? "idle" : n.status === "done" || n.status === "failed" ? n.status : "idle",
      params: readNodeParams(n.params),
      relPath: typeof n.relPath === "string" ? n.relPath : undefined,
      error: typeof n.error === "string" ? n.error : undefined,
      shotId: typeof n.shotId === "string" && n.shotId !== "" ? n.shotId : undefined,
    });
  }
  const ids = new Set(nodes.map((n) => n.id));
  const rawEdges = Array.isArray(o.canvasEdges) ? o.canvasEdges : [];
  const edges: StudioCanvasEdge[] = [];
  for (const e of rawEdges) {
    if (e === null || typeof e !== "object") continue;
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) continue;
    if (edges.some((x) => x.from === e.from && x.to === e.to)) continue;
    edges.push({ from: e.from, to: e.to });
  }
  return { canvasNodes: nodes, canvasEdges: edges };
}

/** 落盘时还没有 threadId 的老记录：读进来先当缺字段，再由 assignThreadIds 补齐。 */
type StoredJob = Omit<StudioJob, "threadId"> & { threadId?: string };

/**
 * 老记录里「同一次创作」的判定键：同一页、同样是不是对话、同一句话、同一套参数。
 * 只用于迁移（见 threads.ts）；时间窗由 assignThreadIds 把着，这里只管内容。
 * 提示词为空的不参与判定——空字符串没法说明是不是同一次创作。
 */
function legacyThreadKey(j: StoredJob): string | null {
  const prompt = j.prompt.trim();
  if (prompt === "") return null;
  return [
    j.specId,
    j.pageId,
    j.inChat === false ? "off" : "on",
    j.kind ?? "video",
    j.model,
    j.ratio,
    j.res,
    String(j.secs),
    prompt,
  ].join("\u0000");
}

/** 历史任务：坏数据直接丢，但跑了一半的记住是「中断」而不是一直转。 */
function readJobs(o: Partial<StudioState>): Pick<StudioState, "jobs" | "openJobId"> {
  const raw = Array.isArray(o.jobs) ? o.jobs : [];
  const stored: StoredJob[] = [];
  for (const j of raw) {
    if (j === null || typeof j !== "object") continue;
    if (typeof j.id !== "string" || j.id === "") continue;
    const status: StudioJob["status"] =
      j.status === "done" || j.status === "failed" || j.status === "canceled"
        ? j.status
        : j.status === "running"
          ? "interrupted"
          : "failed";
    stored.push({
      id: j.id,
      specId: typeof j.specId === "string" ? j.specId : "",
      pageId: typeof j.pageId === "string" ? j.pageId : "",
      prompt: typeof j.prompt === "string" ? j.prompt : "",
      ...(j.kind === "image" || j.kind === "video" ? { kind: j.kind } : {}),
      model: typeof j.model === "string" ? j.model : "",
      ratio: typeof j.ratio === "string" ? j.ratio : "16:9",
      res: typeof j.res === "string" ? j.res : "720p",
      secs: Number.isFinite(j.secs) ? Number(j.secs) : 5,
      createdAt: Number.isFinite(j.createdAt) ? Number(j.createdAt) : 0,
      status,
      ...(typeof j.inChat === "boolean" ? { inChat: j.inChat } : {}),
      ...(typeof j.relPath === "string" ? { relPath: j.relPath } : {}),
      ...(Number.isFinite(j.bytes) ? { bytes: Number(j.bytes) } : {}),
      ...(Number.isFinite(j.elapsedMs) ? { elapsedMs: Number(j.elapsedMs) } : {}),
      ...(Number.isFinite(j.startedAt) ? { startedAt: Number(j.startedAt) } : {}),
      ...(typeof j.error === "string" ? { error: j.error } : {}),
      ...(Array.isArray(j.refPaths)
        ? { refPaths: j.refPaths.filter((p: unknown): p is string => typeof p === "string" && p !== "") }
        : {}),
      ...(typeof j.threadId === "string" && j.threadId !== "" ? { threadId: j.threadId } : {}),
    });
  }
  return {
    jobs: assignThreadIds(stored, legacyThreadKey).slice(0, 60),
    openJobId: typeof o.openJobId === "string" ? o.openJobId : undefined,
  };
}

/** 分镜表：镜号、台词、take 都是用户的东西，坏一条只去那一条。 */
function readShots(o: Partial<StudioState>): Pick<StudioState, "shots" | "shotsSchema"> {
  if (o.shotsSchema !== SHOTS_SCHEMA) return { shots: {}, shotsSchema: SHOTS_SCHEMA };
  const raw = o.shots;
  if (raw === null || typeof raw !== "object") return { shots: {}, shotsSchema: SHOTS_SCHEMA };
  const out: Record<string, readonly StudioShot[]> = {};
  for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const shots: StudioShot[] = [];
    for (const it of list) {
      if (it === null || typeof it !== "object") continue;
      const s = it as Partial<StudioShot>;
      if (typeof s.id !== "string" || s.id === "") continue;
      shots.push({
        id: s.id,
        no: Number.isFinite(s.no) ? Number(s.no) : shots.length + 1,
        brief: typeof s.brief === "string" ? s.brief : "",
        ...(typeof s.line === "string" && s.line !== "" ? { line: s.line } : {}),
        ...(typeof s.size === "string" && s.size !== "" ? { size: s.size } : {}),
        ...(typeof s.angle === "string" && s.angle !== "" ? { angle: s.angle } : {}),
        ...(typeof s.move === "string" && s.move !== "" ? { move: s.move } : {}),
        ...(typeof s.scene === "string" && s.scene !== "" ? { scene: s.scene } : {}),
        dur: Number.isFinite(s.dur) && Number(s.dur) > 0 ? Number(s.dur) : 5,
        ...(s.key === true ? { key: true } : {}),
        refs: Array.isArray(s.refs) ? s.refs.filter((p): p is string => typeof p === "string" && p !== "") : [],
        takes: Array.isArray(s.takes) ? s.takes.filter((p): p is string => typeof p === "string" && p !== "") : [],
        ...(typeof s.pick === "string" && s.pick !== "" ? { pick: s.pick } : {}),
      });
    }
    shots.sort((a, b) => a.no - b.no);
    if (shots.length > 0) out[key] = shots;
  }
  return { shots: out, shotsSchema: SHOTS_SCHEMA };
}

/**
 * 保存下来的画布项目。一份坏数据只丢那一条，不拖垮整个列表。
 *
 * 节点的解析复用 readCanvas —— 旧画布里存的节点形状与新的一致，不必写两遍。
 */
function readCanvasDocs(o: Partial<StudioState>): Pick<StudioState, "canvases" | "canvasId"> {
  const raw = Array.isArray(o.canvases) ? o.canvases : [];
  const docs: StudioCanvasDoc[] = [];
  for (const d of raw) {
    if (d === null || typeof d !== "object") continue;
    if (typeof d.id !== "string" || d.id === "") continue;
    const inner = readCanvas({ canvasNodes: d.nodes, canvasEdges: d.edges });
    const nodes = inner.canvasNodes ?? [];
    if (nodes.length === 0) continue;
    docs.push({
      id: d.id,
      name: typeof d.name === "string" && d.name !== "" ? d.name : "未命名画布",
      updatedAt: Number.isFinite(d.updatedAt) ? Number(d.updatedAt) : 0,
      nodes,
      edges: inner.canvasEdges ?? [],
      mode: d.mode === "drama" ? "drama" : "free",
      ...(typeof d.specId === "string" && d.specId !== "" ? { specId: d.specId } : {}),
      ...(typeof d.pageId === "string" && d.pageId !== "" ? { pageId: d.pageId } : {}),
    });
  }
  docs.sort((a, b) => b.updatedAt - a.updatedAt);
  const open = docs.find((d) => d.id === (typeof o.canvasId === "string" ? o.canvasId : ""));
  return {
    canvases: docs,
    canvasId: typeof o.canvasId === "string" && o.canvasId !== "" ? o.canvasId : undefined,
    // 编辑区属于谁跟着打开的那份文档走：单存 canvasMode 会和实际打开的画布错位。
    ...(open !== undefined
      ? { canvasMode: open.mode ?? "free", canvasSpecId: open.specId, canvasPageId: open.pageId }
      : {}),
  };
}

/** localStorage 可能被禁用或写满：读/写都不能把界面打挂。 */
/**
 * 上一版把短剧当成独立工作台存过（侧栏因此多出「未命名短剧」），这里把它们并回短剧列表，
 * 草稿和分镜按新 key 搬过去，不然用户已经写的东西会在升级后消失。
 */
function migrateLegacyDramas(s: StudioState): StudioState {
  const legacy = s.custom.filter((x) => x.drama === true);
  if (legacy.length === 0) return s;
  const dramas = [...(s.dramas ?? [])];
  const draft = { ...s.draft };
  const shots = { ...(s.shots ?? {}) };
  let activeId = s.activeId;
  let pageId = s.pageId;
  for (const spec of legacy) {
    const page = spec.pages[0];
    if (page !== undefined) {
      const from = uiKey(spec.id, page.id);
      const to = uiKey(DRAMA_SPEC_ID, spec.id);
      const text = draft[from];
      if (text !== undefined) {
        draft[to] = text;
        delete draft[from];
      }
      const list = shots[from];
      if (list !== undefined) {
        shots[to] = list;
        delete shots[from];
      }
    }
    if (!dramas.some((d) => d.id === spec.id)) {
      dramas.push({ id: spec.id, name: spec.name, createdAt: 0 });
    }
    if (activeId === spec.id) {
      activeId = DRAMA_SPEC_ID;
      pageId = spec.id;
    }
  }
  return { ...s, custom: s.custom.filter((x) => x.drama !== true), dramas, draft, shots, activeId, pageId };
}

/**
 * 老数据里 draft 就是剧本正文（两处共用）：搬进 scripts，再把 draft 那一格清掉。
 * 只动短剧的集页，普通会话的 draft 就是输入框本身，不能碰。
 */
function migrateDraftToScripts(s: StudioState): StudioState {
  const draft = { ...s.draft };
  const scripts = { ...s.scripts };
  for (const drama of dramasOf(s)) {
    for (const ep of episodesOf(drama)) {
      const key = uiKey(DRAMA_SPEC_ID, episodePage(drama, ep));
      const text = draft[key];
      if (text === undefined) continue;
      if ((scripts[key] ?? "").trim() === "" && text.trim() !== "") scripts[key] = text;
      delete draft[key];
    }
  }
  return { ...s, draft, scripts };
}

/**
 * 老数据里连建的两集会撞同一个 id（都是时间戳），页面 id 一样，于是点一集几集一起亮。
 * 加载时给撞车的重新发号：第一个留着，后面各拿一个新 id，已经写的内容归第一个。
 */
function repairEpisodeIds(s: StudioState): StudioState {
  let touched = false;
  const dramas = (s.dramas ?? []).map((d) => {
    const eps = d.episodes;
    if (eps === undefined || eps.length < 2) return d;
    const seen = new Set<string>();
    const next: StudioEpisode[] = [];
    for (let i = 0; i < eps.length; i += 1) {
      const ep = eps[i];
      if (ep === undefined) continue;
      if (!seen.has(ep.id)) {
        seen.add(ep.id);
        next.push(ep);
        continue;
      }
      touched = true;
      const stamp = Date.now().toString(36);
      let id = `ep-${stamp}-${i}`;
      for (let n = i; seen.has(id); n += 1) id = `ep-${stamp}-${n}`;
      seen.add(id);
      next.push({ ...ep, id });
    }
    return { ...d, episodes: next };
  });
  return touched ? { ...s, dramas } : s;
}

/** localStorage 可能被禁用或写满：读/写都不能把界面打挂。 */
function safeRead(): StudioState {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === null) return emptyState();
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return emptyState();
    const o = parsed as Partial<StudioState>;
    const base: StudioState = {
      activeId: typeof o.activeId === "string" ? o.activeId : emptyState().activeId,
      pageId: typeof o.pageId === "string" ? o.pageId : emptyState().pageId,
      custom: Array.isArray(o.custom) ? (o.custom as StudioSpec[]) : [],
      draft: o.draft !== null && typeof o.draft === "object" ? (o.draft as Record<string, string>) : {},
      scripts: o.scripts !== null && typeof o.scripts === "object" ? (o.scripts as Record<string, string>) : {},
      params: o.params !== null && typeof o.params === "object" ? (o.params as Record<string, Record<string, string>>) : {},
      skills: o.skills !== null && typeof o.skills === "object" ? (o.skills as Record<string, Record<string, boolean>>) : {},
      carry: o.carry !== null && typeof o.carry === "object" ? (o.carry as Record<string, boolean>) : {},
      ...readCanvas(o),
      ...readCanvasDocs(o),
      ...readJobs(o),
      ...readShots(o),
      dramas: Array.isArray(o.dramas)
        ? o.dramas.filter(
            (d): d is StudioDrama =>
              d !== null &&
              typeof d === "object" &&
              typeof (d as StudioDrama).id === "string" &&
              (d as StudioDrama).id !== "",
          )
        : [],
    };
    return repairEpisodeIds(migrateDraftToScripts(migrateLegacyDramas(base)));
  } catch {
    return emptyState();
  }
}

let state: StudioState = safeRead();
const listeners = new Set<() => void>();

function persist(): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // 存不下就只活在内存里：偏好丢了不至于影响这一次创作。
  }
}

function commit(next: StudioState): void {
  state = withCanvasSaved(next);
  persist();
  for (const fn of listeners) fn();
}

/**
 * 短剧画布的默认名字：用「短剧名 · 页名」而不是「未命名画布 3」，
 * 否则同一部剧的几个页面在列表里长得一模一样。
 */
function dramaCanvasName(s: StudioState, existing: readonly StudioCanvasDoc[]): string {
  const spec = s.canvasSpecId !== undefined ? specById(s.canvasSpecId, s) : null;
  const page = spec?.pages.find((p) => p.id === s.canvasPageId);
  const base = spec !== null && page !== undefined ? `${spec.name} · ${page.name}` : "短剧画布";
  let name = base;
  for (let i = 2; existing.some((d) => d.name === name); i += 1) name = `${base} ${i}`;
  return name;
}

/**
 * 画布随手写进「我的画布」：画到一半关窗口不该丢。
 *
 * 空画布不落盘 —— 否则一进画布页就多出一个空项目，资产页的「还没有画布」永远不出现。
 * 第一次有节点时才分配 id，之后每次 commit 都盖同一份。
 */
function withCanvasSaved(s: StudioState): StudioState {
  const nodes = s.canvasNodes ?? [];
  if (nodes.length === 0) return s;
  const existing = s.canvases ?? [];
  const id = s.canvasId !== undefined && s.canvasId !== "" ? s.canvasId : `cv-${Date.now().toString(36)}`;
  const at = existing.findIndex((d) => d.id === id);
  const mode: CanvasDocMode = s.canvasMode === "drama" ? "drama" : "free";
  const name = at >= 0 ? existing[at]!.name : mode === "drama" ? dramaCanvasName(s, existing) : `未命名画布 ${existing.length + 1}`;
  const doc: StudioCanvasDoc = {
    id,
    name,
    updatedAt: Date.now(),
    nodes,
    edges: s.canvasEdges ?? [],
    mode,
    ...(mode === "drama" ? { specId: s.canvasSpecId, pageId: s.canvasPageId } : {}),
  };
  const canvases = at >= 0 ? existing.map((d, i) => (i === at ? doc : d)) : [doc, ...existing];
  return { ...s, canvasId: id, canvases };
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getSnapshot(): StudioState {
  return state;
}

/* ── 选择器 ───────────────────────────────────────────────── */

export function allSpecs(s: StudioState = state): readonly StudioSpec[] {
  return [...builtinSpecs(), ...s.custom];
}

export function specById(id: string, s: StudioState = state): StudioSpec | null {
  return allSpecs(s).find((spec) => spec.id === id) ?? null;
}

/** 当前工作台：activeId 失效（卸了、删了）时回落第一个模板，不留在空白页。 */
export function activeSpec(s: StudioState = state): StudioSpec {
  const all = allSpecs(s);
  // 模板表与自建表由同一处维护，非空由构造保证（删到空时 createSpec 会重建默认项）。
  return specById(s.activeId, s) ?? all[0]!;
}

/** 当前页：pageId 失效时回落第一页；指向某部短剧（或某一集）时就拿出那一集的合成页。 */
export function activePage(s: StudioState = state): StudioSpec["pages"][number] {
  const spec = activeSpec(s);
  const page = spec.pages.find((p) => p.id === s.pageId);
  if (page !== undefined) return page;
  const drama = dramaById(s.pageId, s);
  if (drama !== null) {
    const eps = episodesOf(drama);
    const ep = eps.find((e) => episodePage(drama, e) === drama.id) ?? eps[0];
    return { id: drama.id, name: ep === undefined ? drama.name : ep.name, blocks: [] };
  }
  const hit = episodeOf(s.pageId, s);
  if (hit !== null) return { id: hit.pageId, name: hit.ep.name, blocks: [] };
  return spec.pages[0]!;
}

/* ── 直连生成的历史 ─────────────────────────────────────── */

export function jobsOf(s: StudioState = state): readonly StudioJob[] {
  return s.jobs ?? [];
}

/** 这一页自己的生成记录，新的在前：侧栏「对话」底下就列它。 */
export function jobsOfPage(specId: string, pageId: string, s: StudioState = state): readonly StudioJob[] {
  return jobsOf(s).filter((j) => j.specId === specId && j.pageId === pageId);
}

/** 一条会话里的全部版本，新的在前。 */
export function jobsOfThread(threadId: string, s: StudioState = state): readonly StudioJob[] {
  return jobsOfThreadIn(jobsOf(s), threadId);
}

/** 这套工作台里算得上「对话」的记录（老的没标 inChat 也算，与侧栏口径一致）。 */
export function chatJobsOf(specId: string, s: StudioState = state): readonly StudioJob[] {
  return jobsOf(s).filter((j) => j.specId === specId && j.inChat !== false);
}

/** 侧栏「本工作台对话」：一条会话一行，不是一版一行。 */
export function chatThreadsOf(specId: string, s: StudioState = state): readonly StudioThread<StudioJob>[] {
  return groupThreads(chatJobsOf(specId, s));
}

/** 这一页的会话：会话线程条与版本面板都按它画。 */
export function threadsOfPage(
  specId: string,
  pageId: string,
  s: StudioState = state,
): readonly StudioThread<StudioJob>[] {
  return groupThreads(jobsOfPage(specId, pageId, s));
}

/** 这条记录属于哪条会话：调用方不用自己管缺字段的情况。 */
export { threadOf };

/** 一个 jobId 属于哪条会话；找不到就给空串（侧栏高亮用）。 */
export function threadOfJob(id: string, s: StudioState = state): string {
  const job = jobOf(id, s);
  return job === undefined ? "" : threadOf(job);
}

/** 开一单：先进列表，状态写 running；完成后用 patchJob 改成 done。 */
export function addJob(job: StudioJob): void {
  commit({ ...state, jobs: [job, ...(state.jobs ?? [])].slice(0, 60) });
}

export function patchJob(id: string, patch: Partial<Omit<StudioJob, "id">>): void {
  const jobs = state.jobs ?? [];
  if (!jobs.some((j) => j.id === id)) return;
  commit({ ...state, jobs: jobs.map((j) => (j.id === id ? { ...j, ...patch } : j)) });
}

/**
 * 记下这一单真正开跑的时刻，只写一次。
 * 进度条靠它算百分比：存在记录里而不是组件内存里，切屏回来不会从 0 重爬。
 */
export function markJobStarted(id: string, at: number): void {
  const jobs = state.jobs ?? [];
  const hit = jobs.find((j) => j.id === id);
  if (hit === undefined || hit.startedAt !== undefined) return;
  commit({ ...state, jobs: jobs.map((j) => (j.id === id ? { ...j, startedAt: at } : j)) });
}

/** 侧栏点了一条对话：打开它，主区域换成那条对话的会话视图。 */
export function openJob(id: string): void {
  commit({ ...state, openJobId: id, topView: "chat" });
}

/** 关掉当前对话，回创作页。 */
export function closeJob(): void {
  if (state.openJobId === undefined || state.openJobId === "") return;
  commit({ ...state, openJobId: "", topView: "create" });
}

/** 会话的名字；改过就是改过的，没改过返回空串，由调用方拿提示词兜底。 */
export function threadTitleOf(threadId: string, s: StudioState = state): string {
  return threadId === "" ? "" : s.threadTitles?.[threadId] ?? "";
}

/** 给会话改名；传空串等于恢复「显示最新一版的提示词」。 */
export function setThreadTitle(threadId: string, title: string): void {
  if (threadId === "") return;
  const trimmed = title.trim();
  const titles = { ...(state.threadTitles ?? {}) };
  if (trimmed === "") delete titles[threadId];
  else titles[threadId] = trimmed;
  commit({ ...state, threadTitles: titles });
}

/**
 * 删掉一条会话：它的每一版记录一起走，挂在镜头上的 take/pick 也一并摘掉，
 * 免得分镜表里留一个指向空记录的引用。
 */
export function removeThread(threadId: string): void {
  if (threadId === "") return;
  const doomed = new Set(jobsOfThread(threadId).map((j) => j.id));
  if (doomed.size === 0) return;
  const shots = { ...(state.shots ?? {}) };
  let shotsChanged = false;
  for (const key of Object.keys(shots)) {
    const list = shots[key] ?? [];
    const next = list.map((shot) => {
      const hitPick = shot.pick !== undefined && doomed.has(shot.pick);
      const hitTake = shot.takes.some((id) => doomed.has(id));
      if (!hitPick && !hitTake) return shot;
      return {
        ...shot,
        takes: shot.takes.filter((id) => !doomed.has(id)),
        ...(shot.pick === undefined || hitPick ? {} : { pick: shot.pick }),
      };
    });
    if (next.some((shot, i) => shot !== list[i])) {
      shots[key] = next;
      shotsChanged = true;
    }
  }
  const titles = { ...(state.threadTitles ?? {}) };
  delete titles[threadId];
  const pins = { ...(state.threadPins ?? {}) };
  delete pins[threadId];
  const stillOpen =
    state.openJobId !== undefined && state.openJobId !== "" && doomed.has(state.openJobId);
  commit({
    ...state,
    jobs: jobsOf().filter((j) => !doomed.has(j.id)),
    threadTitles: titles,
    threadPins: pins,
    ...(shotsChanged ? { shots } : {}),
    ...(stillOpen ? { openJobId: "", topView: "create" as const } : {}),
  });
}

/** 置顶 / 取消置顶一条对话：置顶时间戳就是排序键。 */
export function pinThread(threadId: string, on: boolean): void {
  if (threadId === "") return;
  const pins = { ...(state.threadPins ?? {}) };
  if (on) pins[threadId] = Date.now();
  else delete pins[threadId];
  commit({ ...state, threadPins: pins });
}

export function threadPinnedAt(threadId: string, s: StudioState = state): number {
  return threadId === "" ? 0 : s.threadPins?.[threadId] ?? 0;
}

/**
 * 这条对话的记录；老记录被清掉时返回 undefined，不至于把页面弄崩。
 */
export function jobOf(id: string, s: StudioState = state): StudioJob | undefined {
  if (id === "") return undefined;
  return jobsOf(s).find((j) => j.id === id);
}

/* ── 分镜表 ───────────────────────────────────────────────── */

export function shotsOf(specId: string, pageId: string, s: StudioState = state): readonly StudioShot[] {
  return s.shots?.[uiKey(specId, pageId)] ?? [];
}

/** 一镜的 take（按时间正序）：记录被清掉的那些直接略过，不让界面空在那里。 */
export function takesOf(shot: StudioShot, s: StudioState = state): readonly StudioJob[] {
  return shot.takes.map((id) => jobOf(id, s)).filter((j): j is StudioJob => j !== undefined);
}

/** 一镜当下算什么状态：从 take 推，不另存一份会漂的字段。 */
export type ShotState = "empty" | "run" | "ready" | "done" | "fail";

export function shotState(shot: StudioShot, s: StudioState = state): ShotState {
  const takes = takesOf(shot, s);
  /* 先在跑的那一单优先：重新生成时 pick 还指着上一版，
     先看 pick 就会让卡片一直停在「已完成」，看着像按钮没点动。 */
  if (takes.some((j) => j.status === "running")) return "run";
  if (shot.pick !== undefined) {
    return jobOf(shot.pick, s)?.status === "done" ? "done" : "fail";
  }
  if (takes.some((j) => j.status === "done")) return "ready";
  if (takes.length > 0) return "fail";
  return "empty";
}

function writeShots(specId: string, pageId: string, list: readonly StudioShot[]): void {
  commit({ ...state, shots: { ...(state.shots ?? {}), [uiKey(specId, pageId)]: list } });
}

function renumber(list: readonly StudioShot[]): readonly StudioShot[] {
  return list.map((s, i) => (s.no === i + 1 ? s : { ...s, no: i + 1 }));
}

/** 加一镜：默认时长跟着当前规格走，不写死一个跟设置不一致的数。 */
export function addShot(specId: string, pageId: string, seed?: Partial<StudioShot>): string {
  const list = [...shotsOf(specId, pageId)];
  const id = `sh-${Date.now().toString(36)}-${list.length}`;
  list.push({
    id,
    no: list.length + 1,
    brief: seed?.brief ?? "",
    dur: seed?.dur ?? (Number(state.durationSec) > 0 ? Number(state.durationSec) : 5),
    takes: [],
    ...(seed?.line === undefined ? {} : { line: seed.line }),
    ...(seed?.who === undefined ? {} : { who: seed.who }),
    ...(seed?.size === undefined ? {} : { size: seed.size }),
    ...(seed?.angle === undefined ? {} : { angle: seed.angle }),
    ...(seed?.move === undefined ? {} : { move: seed.move }),
    ...(seed?.scene === undefined ? {} : { scene: seed.scene }),
    ...(seed?.action === undefined ? {} : { action: seed.action }),
    ...(seed?.detail === undefined ? {} : { detail: seed.detail }),
    ...(seed?.light === undefined ? {} : { light: seed.light }),
    ...(seed?.sound === undefined ? {} : { sound: seed.sound }),
    ...(seed?.key === true ? { key: true } : {}),
    ...(seed?.refs === undefined ? {} : { refs: [...seed.refs] }),
  });
  writeShots(specId, pageId, list);
  return id;
}

/**
 * 在某一镜的左侧或右侧插一镜：右键菜单用。
 * 插完整段重排镜号，跟删一镜同一套规则（不留空洞）。
 */
export function insertShot(
  specId: string,
  pageId: string,
  nearId: string,
  side: "before" | "after",
): string | null {
  const list = shotsOf(specId, pageId);
  const at = list.findIndex((s) => s.id === nearId);
  if (at < 0) return null;
  const id = `sh-${Date.now().toString(36)}-i${at}`;
  const next = [...list];
  next.splice(side === "before" ? at : at + 1, 0, {
    id,
    no: 0,
    brief: "",
    dur: Number(state.durationSec) > 0 ? Number(state.durationSec) : 5,
    takes: [],
  });
  writeShots(specId, pageId, renumber(next));
  return id;
}

export function updateShot(
  specId: string,
  pageId: string,
  id: string,
  patch: Partial<Omit<StudioShot, "id" | "takes">>,
): void {
  writeShots(
    specId,
    pageId,
    shotsOf(specId, pageId).map((s) => {
      if (s.id !== id) return s;
      /* 手改过画面描述就以人写的那段为准：旧的七段字段留着不管，生成时会和它打架，
         同一句动作在提示词里出现两遍。单独改某一个字段时不触发这个清空。 */
      const rewrite =
        patch.brief !== undefined &&
        patch.action === undefined &&
        patch.detail === undefined &&
        patch.scene === undefined &&
        patch.light === undefined &&
        patch.sound === undefined;
      return rewrite
        ? { ...s, ...patch, action: undefined, detail: undefined, scene: undefined, light: undefined, sound: undefined }
        : { ...s, ...patch };
    }),
  );
}

/** 删一镜：后面的镜号递补，不留空洞。 */
export function removeShot(specId: string, pageId: string, id: string): void {
  writeShots(
    specId,
    pageId,
    renumber(shotsOf(specId, pageId).filter((s) => s.id !== id)),
  );
}

export function moveShot(specId: string, pageId: string, id: string, delta: number): void {
  const list = [...shotsOf(specId, pageId)];
  const at = list.findIndex((s) => s.id === id);
  const to = at + delta;
  if (at < 0 || to < 0 || to >= list.length) return;
  const [item] = list.splice(at, 1);
  if (item === undefined) return;
  list.splice(to, 0, item);
  writeShots(specId, pageId, renumber(list));
}

/** 一条生成挂到镜上：同一镜跑几次就是几个 take，不再长出新镜。 */
export function attachTake(specId: string, pageId: string, shotId: string, jobId: string): void {
  writeShots(
    specId,
    pageId,
    shotsOf(specId, pageId).map((s) =>
      s.id === shotId && !s.takes.includes(jobId) ? { ...s, takes: [...s.takes, jobId] } : s,
    ),
  );
}

/** 定这一镜用哪一条 take。 */
export function pickTake(specId: string, pageId: string, shotId: string, jobId: string): void {
  writeShots(
    specId,
    pageId,
    shotsOf(specId, pageId).map((s) => (s.id === shotId ? { ...s, pick: jobId } : s)),
  );
}

/** 清空重建：旧记录归组归错了时能重来一次。 */
export function resetShots(specId: string, pageId: string): void {
  writeShots(specId, pageId, []);
}

/**
 * 旧记录归组：以前「一次生成 = 一镜」，所以同一句提示词的重试现在合成同一镜的多条 take。
 * 图片不算镜头（短剧要的是视频），太短的试 prompt 也丢掉。
 */
export function adoptLegacyShots(specId: string, pageId: string): void {
  if (shotsOf(specId, pageId).length > 0) return;
  const jobs = [...jobsOfPage(specId, pageId)].reverse();
  const list: StudioShot[] = [];
  for (const j of jobs) {
    if (j.kind === "image") continue;
    const brief = j.prompt.trim();
    if (brief.length < 4) continue;
    const hit = list.find((s) => s.brief === brief);
    if (hit !== undefined) {
      hit.takes.push(j.id);
      continue;
    }
    list.push({
      id: `sh-${j.id}`,
      no: list.length + 1,
      brief,
      dur: j.secs > 0 ? j.secs : 5,
      takes: [j.id],
    });
  }
  if (list.length === 0) return;
  writeShots(specId, pageId, list);
}

export function draftOf(specId: string, pageId: string, s: StudioState = state): string {
  return s.draft[uiKey(specId, pageId)] ?? "";
}

/** 参数生效值：用户动过用用户的，否则用 spec 里的默认值。 */
export function paramOf(specId: string, pageId: string, p: StudioParam, s: StudioState = state): string {
  const map = s.params[uiKey(specId, pageId)];
  return map?.[p.key] ?? p.value;
}

export function skillOn(specId: string, pageId: string, sk: StudioSkill, s: StudioState = state): boolean {
  const map = s.skills[uiKey(specId, pageId)];
  return map?.[sk.name] ?? sk.on;
}

/** 是否把工作台设定（参数 + 技能）追加到每一轮；未设置时为开。 */
export function carryOn(specId: string, pageId: string, s: StudioState = state): boolean {
  return s.carry[uiKey(specId, pageId)] ?? true;
}

/** 一轮真正发出去的文本：用户原话 + 工作台设定。关掉开关就原样发出。 */
export function withSettings(
  text: string,
  specId: string,
  pageId: string,
  page: StudioSpec["pages"][number],
  s: StudioState = state,
): string {
  if (!carryOn(specId, pageId, s)) return text;
  const lines: string[] = [];
  const params = page.blocks.filter((b): b is Extract<typeof b, { type: "composer" }> => b.type === "composer");
  const kv = params.flatMap((b) => b.params.map((p) => `${p.key} ${paramOf(specId, pageId, p, s)}`));
  if (kv.length > 0) lines.push(kv.join(" · "));
  const on = params.flatMap((b) => b.skills.filter((sk) => skillOn(specId, pageId, sk, s)).map((sk) => sk.name));
  if (on.length > 0) lines.push(`技能：${on.join("、")}`);
  if (lines.length === 0) return text;
  return `${text}\n\n【工作台设定】${lines.join("；")}`;
}

/* ── 变更 ─────────────────────────────────────────────────── */

export function openSpec(specId: string, pageId?: string): void {
  const spec = specById(specId);
  if (spec === null) return;
  const nextPage = pageId ?? spec.pages[0]?.id ?? "";
  commit({ ...state, activeId: specId, pageId: nextPage, topView: "create" });
}

export function openPage(specId: string, pageId: string): void {
  commit({ ...state, activeId: specId, pageId });
}

/** 这一集的剧本正文。跟输入框草稿是两回事，只来自导入或手动输入。 */
export function scriptOf(specId: string, pageId: string, s: StudioState = state): string {
  return s.scripts[uiKey(specId, pageId)] ?? "";
}

export function setScriptText(specId: string, pageId: string, text: string): void {
  const key = uiKey(specId, pageId);
  commit({ ...state, scripts: { ...state.scripts, [key]: text } });
}

export function setDraft(specId: string, pageId: string, text: string): void {
  const key = uiKey(specId, pageId);
  commit({ ...state, draft: { ...state.draft, [key]: text } });
}

export function setParam(specId: string, pageId: string, key: string, value: string): void {
  const k = uiKey(specId, pageId);
  const current = state.params[k] ?? {};
  commit({ ...state, params: { ...state.params, [k]: { ...current, [key]: value } } });
}

export function toggleSkill(specId: string, pageId: string, name: string, on: boolean): void {
  const k = uiKey(specId, pageId);
  const current = state.skills[k] ?? {};
  commit({ ...state, skills: { ...state.skills, [k]: { ...current, [name]: on } } });
}

export function setCarry(specId: string, pageId: string, on: boolean): void {
  commit({ ...state, carry: { ...state.carry, [uiKey(specId, pageId)]: on } });
}

/** 复制一份模板并切过去：这是「新建工作台」的最小可用形态（后续再接需求生成）。 */
export function duplicateSpec(fromId: string, name?: string): string | null {
  const from = specById(fromId);
  if (from === null) return null;
  const id = `custom-${Date.now().toString(36)}`;
  const copy: StudioSpec = {
    ...from,
    id,
    name: name ?? `${from.name} 副本`,
    builtin: false,
  };
  commit({ ...state, custom: [...state.custom, copy], activeId: id, pageId: copy.pages[0]?.id ?? "" });
  return id;
}

/** 造一条只有一页的空工作台，名字由用户给（侧栏「新建」直接可用）。 */
export function createSpec(name: string): string {
  const id = `custom-${Date.now().toString(36)}`;
  const spec: StudioSpec = {
    id,
    name: name.trim() === "" ? "新工作台" : name.trim(),
    tagline: "从一句话长出来，随时可以改",
    icon: "spark",
    builtin: false,
    pages: [
      {
        id: "create",
        name: "创作",
        blocks: [
          { type: "hero", title: "从这里开始", sub: "在下面写清要什么；产物会落在工作区。", chips: ["已接上当前会话"] },
          { type: "composer", placeholder: "说明这一页要做什么…", slots: ["参考图"], params: [], skills: [], cost: 0 },
          { type: "gallery", empty: "还没有产物。" },
        ],
      },
    ],
  };
  commit({ ...state, custom: [...state.custom, spec], activeId: id, pageId: "create" });
  return id;
}

/** 短剧工作室是侧栏一个固定菜单，短剧是它里面的一份。 */
export function dramasOf(s: StudioState = state): readonly StudioDrama[] {
  const list = s.dramas ?? [];
  /* 置顶的排前面：越晚置顶越靠前。sort 是稳定的，没置顶的仍按建立顺序。 */
  if (!list.some((d) => (d.pinned ?? 0) > 0)) return list;
  return [...list].sort((a, b) => (b.pinned ?? 0) - (a.pinned ?? 0));
}

export function dramaById(id: string, s: StudioState = state): StudioDrama | null {
  return dramasOf(s).find((d) => d.id === id) ?? null;
}

/** 一部的集：没写过 episodes 的老数据就是只有一集，那一集就是它自己。 */
export function episodesOf(drama: StudioDrama): readonly StudioEpisode[] {
  const list = drama.episodes ?? [];
  return list.length > 0 ? list : [{ id: drama.id, name: "第 1 集", createdAt: drama.createdAt }];
}

/** 集 → 页面 id。第一集沿用短剧自己的 id，所以早先的数据（草稿/分镜全按 drama.id 记）自动就是第 1 集。 */
export function episodePage(drama: StudioDrama, ep: StudioEpisode): string {
  return ep.id === drama.id ? drama.id : `${drama.id}__${ep.id}`;
}

/** pageId 落在某一集上时，反查它属于哪部、是第几集（顶栏、首页卡片都靠它）。 */
export function episodeOf(
  pageId: string,
  s: StudioState = state,
): { drama: StudioDrama; ep: StudioEpisode; index: number; pageId: string } | null {
  for (const drama of dramasOf(s)) {
    const eps = episodesOf(drama);
    for (let i = 0; i < eps.length; i += 1) {
      const ep = eps[i];
      if (ep !== undefined && episodePage(drama, ep) === pageId) return { drama, ep, index: i, pageId };
    }
  }
  return null;
}

/** 给一部加一集，并把它打开：名字按「第 N 集」排队，不让人手填。 */
export function addEpisode(dramaId: string): StudioEpisode | null {
  const drama = dramaById(dramaId);
  if (drama === null) return null;
  const eps = episodesOf(drama);
  /* 同一毫秒里连建两集（按集导入剧本就是这么连调的）时间戳会撞成同一个 id，
     两集的页面 id 也就一样了，点一集会一起亮、内容还互相覆盖。撞了就往后加序号。 */
  const stamp = Date.now().toString(36);
  let id = `ep-${stamp}`;
  for (let n = eps.length; eps.some((e) => e.id === id); n += 1) id = `ep-${stamp}-${n}`;
  const ep: StudioEpisode = {
    id,
    name: `第 ${eps.length + 1} 集`,
    createdAt: Date.now(),
  };
  commit({
    ...state,
    activeId: DRAMA_SPEC_ID,
    pageId: episodePage(drama, ep),
    dramas: dramasOf(state).map((d) => (d.id === dramaId ? { ...d, episodes: [...eps, ep] } : d)),
  });
  return ep;
}

/** 删一集：只删这一集的草稿、正文与分镜，最后一集不允许删（那等于删剧）。 */
export function removeEpisode(dramaId: string, epPageId: string): void {
  const drama = dramaById(dramaId);
  if (drama === null) return;
  const eps = episodesOf(drama);
  if (eps.length <= 1) return;
  const keep = eps.filter((e) => episodePage(drama, e) !== epPageId);
  const draft = { ...state.draft };
  delete draft[uiKey(DRAMA_SPEC_ID, epPageId)];
  const scripts = { ...state.scripts };
  delete scripts[uiKey(DRAMA_SPEC_ID, epPageId)];
  const shots = { ...(state.shots ?? {}) };
  delete shots[uiKey(DRAMA_SPEC_ID, epPageId)];
  commit({
    ...state,
    dramas: dramasOf(state).map((d) => (d.id === dramaId ? { ...d, episodes: keep } : d)),
    draft,
    scripts,
    shots,
    ...(state.pageId === epPageId && keep[0] !== undefined
      ? { pageId: episodePage(drama, keep[0]) }
      : {}),
  });
}

/** 开一部新的：分镜/成片/正文都按 (video-studio, 这一部) 记。首页写的那句只用来起名，不进正文。 */
export function createDrama(name: string): StudioDrama {
  const id = `drama-${Date.now().toString(36)}`;
  const now = Date.now();
  /* 同一个本子传两次就是两部剧：老重名会把首页卡片叠成一样的两张，
     分不清点哪个。后来那个带序号。 */
  const base = name.trim() === "" ? "未命名短剧" : name.trim();
  const taken = new Set((state.dramas ?? []).map((d) => d.name));
  let title = base;
  for (let k = 2; taken.has(title); k += 1) title = `${base}（${k}）`;
  const drama: StudioDrama = {
    id,
    name: title,
    createdAt: now,
    episodes: [{ id, name: "第 1 集", createdAt: now }],
  };
  commit({
    ...state,
    activeId: DRAMA_SPEC_ID,
    pageId: drama.id,
    dramas: [drama, ...dramasOf(state)],
  });
  return drama;
}

/**
 * 改项目设定（题材/风格）。这两项以前只活在设定屏组件的 state 里，
 * 选完切一集就回「未选题材」，所以现在落到短剧上。
 */
export function setDramaSpec(
  id: string,
  patch: { genre?: string; style?: string },
): void {
  const dramas = (state.dramas ?? []).map((d) => {
    if (d.id !== id) return d;
    return {
      ...d,
      ...(patch.genre !== undefined ? { genre: patch.genre } : {}),
      ...(patch.style !== undefined ? { style: patch.style } : {}),
    };
  });
  commit({ ...state, dramas });
}

/** 设/清这一部的封面；传空串就是回到「按镜头推」。 */
export function setDramaCover(id: string, rel: string): void {
  const trimmed = rel.trim();
  commit({
    ...state,
    dramas: dramasOf(state).map((d) => {
      if (d.id !== id) return d;
      const next = { ...d };
      if (trimmed === "") delete next.cover;
      else next.cover = trimmed;
      return next;
    }),
  });
}

export function renameDrama(id: string, name: string): void {
  const trimmed = name.trim();
  if (trimmed === "") return;
  commit({ ...state, dramas: dramasOf(state).map((d) => (d.id === id ? { ...d, name: trimmed } : d)) });
}

/** 删一部：镜头、草稿、正文一起走，否则同名数据会留在 key 里等下一次撞上。 */
/** 置顶 / 取消置顶。没有单独的「位置」字段，置顶时间戳本身就是排序键。 */
export function pinDrama(id: string, on: boolean): void {
  commit({
    ...state,
    dramas: dramasOf(state).map((d) => {
      if (d.id !== id) return d;
      const next = { ...d };
      if (on) next.pinned = Date.now();
      else delete next.pinned;
      return next;
    }),
  });
}

export function removeDrama(id: string): void {
  const draft = { ...state.draft };
  delete draft[uiKey(DRAMA_SPEC_ID, id)];
  const scripts = { ...state.scripts };
  delete scripts[uiKey(DRAMA_SPEC_ID, id)];
  const shots = { ...(state.shots ?? {}) };
  delete shots[uiKey(DRAMA_SPEC_ID, id)];
  const rest = dramasOf(state).filter((d) => d.id !== id);
  const fallOff = state.pageId === id;
  commit({
    ...state,
    dramas: rest,
    draft,
    scripts,
    shots,
    ...(fallOff ? { pageId: rest[0]?.id ?? "" } : {}),
  });
}

export function removeSpec(id: string): void {
  const spec = specById(id);
  if (spec === null || spec.builtin) return;
  const rest = state.custom.filter((s) => s.id !== id);
  const nextActive = state.activeId === id ? (builtinSpecs()[0]?.id ?? "") : state.activeId;
  commit({ ...state, custom: rest, activeId: nextActive, pageId: spec.pages[0]?.id ?? "" });
}

/** 测试与「恢复默认」用。 */
export function resetStudioUi(): void {
  commit(emptyState());
}

/* ── 原型视图与创作设置状态 ───────────────────────────────────────── */

export function topViewOf(s: StudioState = state): StudioTopView {
  return s.topView ?? "create";
}

export function setTopView(view: StudioTopView): void {
  commit({ ...state, topView: view });
}

export function openTpl(tplKey: string): void {
  commit({ ...state, activeTpl: tplKey, topView: "tpl" });
}

/**
 * 点侧栏工作室菜单：回到这个工作室的入口页，而不是上次停的那一屏。
 * （短剧工作室的入口页就是短剧列表，所以 dramaOpen 一并关掉。）
 */
export function openStudioMenu(specId: string, tplKey?: string): void {
  commit({
    ...state,
    activeId: specId,
    ...(tplKey === undefined ? {} : { activeTpl: tplKey }),
    topView: tplKey === undefined ? "create" : "tpl",
    dramaOpen: false,
  });
}

export function dramaOpenOf(s: StudioState = state): boolean {
  return s.dramaOpen === true;
}

export function setDramaOpen(on: boolean): void {
  commit({ ...state, dramaOpen: on });
}

export function activeTplOf(s: StudioState = state): string {
  return s.activeTpl ?? "story";
}

export function genModeOf(s: StudioState = state): string {
  // 默认落在视频：首页输入卡一打开就是要出片，而不是被自动带进 Agent 会话。
  return s.genMode ?? "视频生成";
}

export function setGenMode(mode: string): void {
  commit({ ...state, genMode: mode });
}

export function ratioOf(s: StudioState = state): string {
  return s.ratio ?? "21:9";
}

export function setRatio(ratio: string): void {
  commit({ ...state, ratio });
}

export function resolutionOf(s: StudioState = state): string {
  return s.resolution ?? "720P";
}

export function setResolution(resolution: string): void {
  commit({ ...state, resolution });
}

/** 帧率：没选过按 24。H3 的时间轴就是 24fps，写 30 会让成片变速、音轨跟着快。 */
export function fpsOf(s: StudioState = state): number {
  const v = s.fps;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 24;
}

export function setFps(fps: number): void {
  commit({ ...state, fps });
}

/**
 * 出片档位：草稿还是定稿。
 *
 * 采样分辨率由「设置 → 视频优化」统一决定（不跟着档位变），所以档位管的就是步数。
 */
export type GenerateQuality = "draft" | "final";

/** 没选过就是草稿：先看清楚要拍什么，比一上来等 25 分钟值。 */
export function qualityOf(s: StudioState = state): GenerateQuality {
  return s.quality === "final" ? "final" : "draft";
}

export function setQuality(quality: GenerateQuality): void {
  commit({ ...state, quality });
}

/** 这一档跑几步：主进程上限是 `COMFY_STEPS_MAX`（20），超了会被夹回去。 */
export function stepsOfQuality(s: StudioState = state): number {
  return qualityOf(s) === "final" ? 8 : 4;
}

/**
 * 参考怎么用：和短剧工作室那排生成设置同一套口径。
 *
 * 只有真带参考图时主进程才看这个值，首/尾帧会按顺序取图当片头片尾。
 */
export function refModeOf(s: StudioState = state): string {
  return s.refMode ?? "全能参考";
}

export function setRefMode(refMode: string): void {
  commit({ ...state, refMode });
}

export function durationSecOf(s: StudioState = state): number {
  return s.durationSec ?? 5;
}

export function setDurationSec(durationSec: number): void {
  commit({ ...state, durationSec });
}

/**
 * 没选过出片模型时的默认值。
 *
 * 默认落在云端是个错：本机有 MLX Serve，出片不要 Key、不要联网；而云端没填 Key 时
 * 每一镜都直接失败（「没有 OpenRouter API Key」），用户看到的就是「我明明没选云端，
 * 怎么出一张卡一个云端报错」。出图那边早就是这个约定（`imageModelOf` 默认本地
 * Qwen-Image），视频这里漏了。
 */
import { MODEL_LABELS, VIDEO_MODELS } from "./studio-models";

export const DEFAULT_VIDEO_MODEL = "本地 · ComfyUI（H3 参考）";

export function videoModelOf(s: StudioState = state): string {
  // 清单外的旧选择（LTX / Seedance）一律归到当前唯一那一条：下拉里已经没它们了，
  // 若还把旧值透给主进程，界面显示的和实际跑的就对不上。
  const picked = s.videoModel;
  return picked !== undefined && VIDEO_MODELS.some((m) => m.id === picked) ? picked : DEFAULT_VIDEO_MODEL;
}

export function setVideoModel(videoModel: string): void {
  commit({ ...state, videoModel });
}

/** 出图模式用的模型。没选过就选本机 Qwen-Image：不要 key、不要联网。 */
export function imageModelOf(s: StudioState = state): string {
  return s.imageModel ?? "本地 · Qwen-Image（MLX）";
}

export function setImageModel(imageModel: string): void {
  commit({ ...state, imageModel });
}

/**
 * 一条生成记录的一句话参数。图片没有时长，写 `5s` 就是骗人。
 */
export function jobSpecText(job: {
  kind?: "image" | "video";
  model: string;
  ratio: string;
  secs: number;
  res: string;
}): string {
  const parts =
    job.kind === "image"
      ? [MODEL_LABELS[job.model] ?? job.model, job.ratio, job.res]
      : [MODEL_LABELS[job.model] ?? job.model, `${job.secs}s`, job.ratio, job.res];
  return parts.filter((v) => v !== "").join(" · ");
}

export function genCountOf(s: StudioState = state): number {
  return s.genCount ?? 1;
}

export function setGenCount(genCount: number): void {
  commit({ ...state, genCount });
}

export function feedTabOf(s: StudioState = state): string {
  return s.feedTab ?? "精选";
}

export function setFeedTab(feedTab: string, toggleOpen?: boolean): void {
  const nextOpen =
    toggleOpen !== undefined
      ? toggleOpen
      : state.feedTab === feedTab
        ? !(state.feedOpen ?? false)
        : true;
  commit({ ...state, feedTab, feedOpen: nextOpen });
}

export function feedOpenOf(s: StudioState = state): boolean {
  return s.feedOpen ?? false;
}

/* ── 画布节点 ─────────────────────────────────────────────── */

export function canvasNodesOf(s: StudioState = state): readonly StudioCanvasNode[] {
  return Array.isArray(s.canvasNodes) ? s.canvasNodes : [];
}

export function canvasEdgesOf(s: StudioState = state): readonly StudioCanvasEdge[] {
  return Array.isArray(s.canvasEdges) ? s.canvasEdges : [];
}

let canvasSeq = 0;

/** 新增一个节点，返回它的 id（调用方要拿它跑生成、接连线）。 */
export function addCanvasNode(input: {
  kind?: CanvasNodeKind;
  prompt: string;
  x: number;
  y: number;
  /** 新建时就带的参数（比如上传得回的 `refPaths`）。 */
  params?: Partial<StudioNodeParams>;
  /** 短剧画布：这一格对应哪个分镜（自由画布不传）。 */
  shotId?: string;
}): string {
  canvasSeq += 1;
  const id = `nd-${Date.now().toString(36)}-${canvasSeq}`;
  const kind = input.kind ?? "text";
  const node: StudioCanvasNode = {
    id,
    kind,
    prompt: input.prompt,
    // 图片节点默认就用图片模型：沿用视频模型的话，第一跳就会被主进程当“认不出的图片模型”拒掉。
    params: { ...DEFAULT_NODE_PARAMS, ...(kind === "image" ? { model: "本地 · Qwen-Image（MLX）" } : {}), ...input.params },
    x: Math.round(input.x),
    y: Math.round(input.y),
    status: "idle",
    ...(input.shotId !== undefined ? { shotId: input.shotId } : {}),
  };
  commit({ ...state, canvasNodes: [...canvasNodesOf(state), node] });
  return id;
}

/** 连一条边：同一对节点不重复，自己连自己不收。 */
export function linkCanvasNodes(from: string, to: string): void {
  if (from === to) return;
  const ids = new Set(canvasNodesOf(state).map((n) => n.id));
  if (!ids.has(from) || !ids.has(to)) return;
  const edges = canvasEdgesOf(state);
  if (edges.some((e) => e.from === from && e.to === to)) return;
  commit({ ...state, canvasEdges: [...edges, { from, to }] });
}

export function unlinkCanvasNodes(from: string, to: string): void {
  commit({ ...state, canvasEdges: canvasEdgesOf(state).filter((e) => !(e.from === from && e.to === to)) });
}

export function patchCanvasNode(id: string, patch: Partial<Omit<StudioCanvasNode, "id">>): void {
  const next = canvasNodesOf(state).map((n) => (n.id === id ? { ...n, ...patch } : n));
  commit({ ...state, canvasNodes: next });
}

export function removeCanvasNode(id: string): void {
  commit({
    ...state,
    canvasNodes: canvasNodesOf(state).filter((n) => n.id !== id),
    canvasEdges: canvasEdgesOf(state).filter((e) => e.from !== id && e.to !== id),
  });
}

export function clearCanvas(): void {
  // 清空 = 开新的一张：canvasId 一起清，否则下次画的东西会把旧项目盖掉。
  commit({
    ...state,
    canvasNodes: [],
    canvasEdges: [],
    canvasId: undefined,
    canvasMode: "free",
    canvasSpecId: undefined,
    canvasPageId: undefined,
  });
}

/* ── 保存的画布文档 ─────────────────────────────────────────── */

/** 资产页「我的画布」列的东西，最近改过的在前。 */
export function canvasDocsOf(s: StudioState = state): readonly StudioCanvasDoc[] {
  return Array.isArray(s.canvases) ? s.canvases : [];
}

/** 当前正在编辑的那一份（还没落过盘时为 null）。 */
export function openCanvasDocOf(s: StudioState = state): StudioCanvasDoc | null {
  const id = s.canvasId;
  if (id === undefined || id === "") return null;
  return canvasDocsOf(s).find((d) => d.id === id) ?? null;
}

/** 从资产页点开一份画布：整份载入编辑区。 */
export function loadCanvasDoc(id: string): void {
  const doc = canvasDocsOf(state).find((d) => d.id === id);
  if (doc === undefined) return;
  commit({
    ...state,
    canvasId: doc.id,
    canvasNodes: doc.nodes,
    canvasEdges: doc.edges,
    canvasMode: doc.mode ?? "free",
    canvasSpecId: doc.specId,
    canvasPageId: doc.pageId,
  });
}

/** 短剧画布上每一格的默认提示词：镜号、场景、景别、机位、运镜、台词都带上，否则丢进模型只剩半句话。 */
function dramaShotPrompt(shot: StudioShot): string {
  const head = [`镜${shot.no}`, shot.scene ?? "", shot.brief].filter((t) => t !== "").join("｜");
  const tail = [
    shot.size !== undefined && shot.size !== "" ? `景别：${shot.size}` : "",
    shot.angle !== undefined && shot.angle !== "" ? `机位：${shot.angle}` : "",
    shot.move !== undefined && shot.move !== "" ? `运镜：${shot.move}` : "",
    shot.line !== undefined && shot.line !== "" ? `台词：${shot.line}` : "",
  ].filter((t) => t !== "");
  return tail.length === 0 ? head : `${head}\n${tail.join("\n")}`;
}

const DRAMA_COLS = 3;
const DRAMA_STEP_X = 340;
const DRAMA_STEP_Y = 300;

/**
 * 把镜表里还没有对应格子的镜头补成节点。
 *
 * 只补不改：已经画过的格子（可能已被手动挪过、改过提示词）不能因为镜头改了 brief 就被覆盖。
 */
export function seedDramaCanvas(specId: string, pageId: string): void {
  const shots = shotsOf(specId, pageId, state);
  const nodes = canvasNodesOf(state);
  const have = new Set(nodes.map((n) => n.shotId).filter((x): x is string => x !== undefined));
  const fresh = shots.filter((s) => !have.has(s.id));
  if (fresh.length === 0) return;

  canvasSeq += 1;
  const base = `nd-${Date.now().toString(36)}-${canvasSeq}`;
  const added: StudioCanvasNode[] = fresh.map((shot, i) => ({
    id: `${base}-${i + 1}`,
    kind: "video",
    prompt: dramaShotPrompt(shot),
    params: {
      ...DEFAULT_NODE_PARAMS,
      dur: typeof shot.dur === "number" && shot.dur > 0 ? shot.dur : DEFAULT_NODE_PARAMS.dur,
      ...(shot.refs !== undefined && shot.refs.length > 0 ? { refPaths: [...shot.refs] } : {}),
    },
    x: 64 + (i % DRAMA_COLS) * DRAMA_STEP_X,
    y: 64 + Math.floor(i / DRAMA_COLS) * DRAMA_STEP_Y,
    status: "idle",
    shotId: shot.id,
  }));

  // 镜头的先后就是这一集的节奏：按镜号串起来，画布上能直接看出故事怎么流。
  const idByShot = new Map<string, string>();
  for (const n of [...nodes, ...added]) if (n.shotId !== undefined) idByShot.set(n.shotId, n.id);
  const edges = [...canvasEdgesOf(state)];
  for (let i = 1; i < shots.length; i += 1) {
    const from = idByShot.get(shots[i - 1]!.id);
    const to = idByShot.get(shots[i]!.id);
    if (from === undefined || to === undefined || from === to) continue;
    if (edges.some((e) => e.from === from && e.to === to)) continue;
    edges.push({ from, to });
  }

  commit({ ...state, canvasNodes: [...nodes, ...added], canvasEdges: edges });
}

/**
 * 打开某一页的短剧画布：已有文档就载入，没有就开一张空的再按镜表播种。
 *
 * 空画布不落盘（见 withCanvasSaved），所以剩下的身份（属于哪个 spec / 页面）先摆在
 * state 上，等第一个节点出来自然写成一份 drama 文档。
 */
export function openDramaCanvas(specId: string, pageId: string): void {
  const doc = canvasDocsOf(state).find((d) => d.mode === "drama" && d.specId === specId && d.pageId === pageId);
  commit({
    ...state,
    canvasId: doc?.id,
    canvasNodes: doc?.nodes ?? [],
    canvasEdges: doc?.edges ?? [],
    canvasMode: "drama",
    canvasSpecId: specId,
    canvasPageId: pageId,
  });
  seedDramaCanvas(specId, pageId);
}

/**
 * Ctrl/⌘+S 显式保存当前画布。
 *
 * 节点改动本来就会自动落盘（见 withCanvasSaved），这一支存在的意义是给用户一个
 * 「我这下真的存住了」的确定感：它一定会刷新 updatedAt，让这份画布跳到列表最前。
 * 空白画布返回 null —— 没东西可存，界面不该弹「已保存」。
 */
export function saveCurrentCanvas(): StudioCanvasDoc | null {
  if (canvasNodesOf(state).length === 0) return null;
  commit({ ...state });
  return openCanvasDocOf(state);
}

/** 重命名：空名字不接受，免得列表里出现一条点不中的灰条。 */
export function renameCanvasDoc(id: string, name: string): void {
  const clean = name.trim();
  if (clean === "") return;
  const docs = canvasDocsOf(state);
  if (!docs.some((d) => d.id === id)) return;
  commit({ ...state, canvases: docs.map((d) => (d.id === id ? { ...d, name: clean } : d)) });
}

/** 删一份画布；删的正是当前打开的，就把编辑区也清掉。 */
export function removeCanvasDoc(id: string): void {
  const docs = canvasDocsOf(state);
  if (!docs.some((d) => d.id === id)) return;
  const isOpen = state.canvasId === id;
  if (isOpen) {
    commit({
      ...state,
      canvases: docs.filter((d) => d.id !== id),
      canvasId: undefined,
      canvasNodes: [],
      canvasEdges: [],
      canvasMode: "free",
      canvasSpecId: undefined,
      canvasPageId: undefined,
    });
    return;
  }
  commit({ ...state, canvases: docs.filter((d) => d.id !== id) });
}
