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

const KEY = "laji.studio.ui.v1";

export type StudioTopView = "create" | "explore" | "canvas" | "tools" | "assets" | "chat" | "tpl";

export interface StudioState {
  /** 当前工作台 id；不存在时回落到第一个内置模板。 */
  activeId: string;
  /** 当前页 id；不存在时回落到该工作台第一页。 */
  pageId: string;
  /** 用户自建的工作台（模板可复制一份改）。 */
  custom: readonly StudioSpec[];
  /** `${specId}:${pageId}` → 输入框草稿。 */
  draft: Record<string, string>;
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
  /** 输入卡左下角生成模式 */
  genMode?: string;
  /** 创作设置：画面比例 */
  ratio?: string;
  /** 创作设置：分辨率 */
  resolution?: string;
  /** 创作设置：视频时长（秒） */
  durationSec?: number;
  /** 创作设置：视频模型。云端模型名，或本机 MLX 的模型短名。 */
  videoModel?: string;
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
  /**
   * 直连生成的历史：即梦那边「一条对话就是一个任务」的等价物。
   *
   * 产物本身仍在工作区文件里，这里只记路径和参数，所以刷新/重启不会丢。
   */
  jobs?: readonly StudioJob[];
  /** 当前打开的是哪一条生成对话（侧栏「对话」点进来的那条）。空 = 创作页。 */
  openJobId?: string;
}

/** 一次直连生成的记录：出现在侧栏「对话」里，点开能回看参数和成品。 */
export interface StudioJob {
  id: string;
  specId: string;
  pageId: string;
  prompt: string;
  model: string;
  ratio: string;
  res: string;
  secs: number;
  createdAt: number;
  /** `interrupted`：上次窗口关掉时还在跑，重启后不会再自己接上。 */
  status: "running" | "done" | "failed" | "canceled" | "interrupted";
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  error?: string;
}

/** 一份画过的画布。资产页能把它们再打开，所以节点和连线要整份留住。 */
export interface StudioCanvasDoc {
  id: string;
  name: string;
  /** 最后一次落盘时间，列表按它倒序。 */
  updatedAt: number;
  nodes: readonly StudioCanvasNode[];
  edges: readonly StudioCanvasEdge[];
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
  model: "Seedance 2.0",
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

/** 历史任务：坏数据直接丢，但跑了一半的记住是「中断」而不是一直转。 */
function readJobs(o: Partial<StudioState>): Pick<StudioState, "jobs" | "openJobId"> {
  const raw = Array.isArray(o.jobs) ? o.jobs : [];
  const jobs: StudioJob[] = [];
  for (const j of raw) {
    if (j === null || typeof j !== "object") continue;
    if (typeof j.id !== "string" || j.id === "") continue;
    const status: StudioJob["status"] =
      j.status === "done" || j.status === "failed" || j.status === "canceled"
        ? j.status
        : j.status === "running"
          ? "interrupted"
          : "failed";
    jobs.push({
      id: j.id,
      specId: typeof j.specId === "string" ? j.specId : "",
      pageId: typeof j.pageId === "string" ? j.pageId : "",
      prompt: typeof j.prompt === "string" ? j.prompt : "",
      model: typeof j.model === "string" ? j.model : "",
      ratio: typeof j.ratio === "string" ? j.ratio : "16:9",
      res: typeof j.res === "string" ? j.res : "720p",
      secs: Number.isFinite(j.secs) ? Number(j.secs) : 5,
      createdAt: Number.isFinite(j.createdAt) ? Number(j.createdAt) : 0,
      status,
      ...(typeof j.relPath === "string" ? { relPath: j.relPath } : {}),
      ...(Number.isFinite(j.bytes) ? { bytes: Number(j.bytes) } : {}),
      ...(Number.isFinite(j.elapsedMs) ? { elapsedMs: Number(j.elapsedMs) } : {}),
      ...(typeof j.error === "string" ? { error: j.error } : {}),
    });
  }
  return {
    jobs: jobs.slice(0, 60),
    openJobId: typeof o.openJobId === "string" ? o.openJobId : undefined,
  };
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
    });
  }
  docs.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    canvases: docs,
    canvasId: typeof o.canvasId === "string" && o.canvasId !== "" ? o.canvasId : undefined,
  };
}

/** localStorage 可能被禁用或写满：读/写都不能把界面打挂。 */
function safeRead(): StudioState {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === null) return emptyState();
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return emptyState();
    const o = parsed as Partial<StudioState>;
    return {
      activeId: typeof o.activeId === "string" ? o.activeId : emptyState().activeId,
      pageId: typeof o.pageId === "string" ? o.pageId : emptyState().pageId,
      custom: Array.isArray(o.custom) ? (o.custom as StudioSpec[]) : [],
      draft: o.draft !== null && typeof o.draft === "object" ? (o.draft as Record<string, string>) : {},
      params: o.params !== null && typeof o.params === "object" ? (o.params as Record<string, Record<string, string>>) : {},
      skills: o.skills !== null && typeof o.skills === "object" ? (o.skills as Record<string, Record<string, boolean>>) : {},
      carry: o.carry !== null && typeof o.carry === "object" ? (o.carry as Record<string, boolean>) : {},
      ...readCanvas(o),
      ...readCanvasDocs(o),
      ...readJobs(o),
    };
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
  const name = at >= 0 ? existing[at]!.name : `未命名画布 ${existing.length + 1}`;
  const doc: StudioCanvasDoc = { id, name, updatedAt: Date.now(), nodes, edges: s.canvasEdges ?? [] };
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

/** 当前页：pageId 失效时回落第一页。 */
export function activePage(s: StudioState = state): StudioSpec["pages"][number] {
  const spec = activeSpec(s);
  return spec.pages.find((p) => p.id === s.pageId) ?? spec.pages[0]!;
}

/* ── 直连生成的历史 ─────────────────────────────────────── */

export function jobsOf(s: StudioState = state): readonly StudioJob[] {
  return s.jobs ?? [];
}

/** 这一页自己的生成记录，新的在前：侧栏「对话」底下就列它。 */
export function jobsOfPage(specId: string, pageId: string, s: StudioState = state): readonly StudioJob[] {
  return jobsOf(s).filter((j) => j.specId === specId && j.pageId === pageId);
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

/** 侧栏点了一条对话：打开它，主区域换成那条对话的会话视图。 */
export function openJob(id: string): void {
  commit({ ...state, openJobId: id, topView: "chat" });
}

/** 关掉当前对话，回创作页。 */
export function closeJob(): void {
  if (state.openJobId === undefined || state.openJobId === "") return;
  commit({ ...state, openJobId: "", topView: "create" });
}

/** 这条对话的记录；老记录被清掉时返回 undefined，不至于把页面弄崩。 */
export function jobOf(id: string, s: StudioState = state): StudioJob | undefined {
  if (id === "") return undefined;
  return jobsOf(s).find((j) => j.id === id);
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

export function activeTplOf(s: StudioState = state): string {
  return s.activeTpl ?? "story";
}

export function genModeOf(s: StudioState = state): string {
  return s.genMode ?? "Agent 模式";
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

export function durationSecOf(s: StudioState = state): number {
  return s.durationSec ?? 5;
}

export function setDurationSec(durationSec: number): void {
  commit({ ...state, durationSec });
}

export function videoModelOf(s: StudioState = state): string {
  return s.videoModel ?? "Seedance 2.0";
}

export function setVideoModel(videoModel: string): void {
  commit({ ...state, videoModel });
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
}): string {
  canvasSeq += 1;
  const id = `nd-${Date.now().toString(36)}-${canvasSeq}`;
  const node: StudioCanvasNode = {
    id,
    kind: input.kind ?? "text",
    prompt: input.prompt,
    params: { ...DEFAULT_NODE_PARAMS, ...input.params },
    x: Math.round(input.x),
    y: Math.round(input.y),
    status: "idle",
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
  commit({ ...state, canvasNodes: [], canvasEdges: [], canvasId: undefined });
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
  commit({ ...state, canvasId: doc.id, canvasNodes: doc.nodes, canvasEdges: doc.edges });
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
  commit({
    ...state,
    canvases: docs.filter((d) => d.id !== id),
    ...(isOpen ? { canvasId: undefined, canvasNodes: [], canvasEdges: [] } : {}),
  });
}
