// 创造模式（Studio）工作台的两条执行嘴。
//
// 1）`studioGenerate` —— 工作台自己出片：舞台的「生成」直接跑一次 provider job，产物落到
//    工作区。参数结构化传下去，时长 / 画幅 / 模型因此是真的生效，而不是写进提示词的一句话。
// 2）`studioDispatch` —— 需要多步推理时才用（分镜脚本、改片、要读工作区素材）：把请求交回
//    用户自己的会话，与在输入框里敲下同一段话等价——模型、工具、配额、权限确认都是用户
//    已经配好的那一套，插件摸不到凭据，也绕不过门控。
//
// 两者的分界是「这一轮要不要 agent 思考」。纯生成不该为此先开一个会话，那会把出片变成
// 「看着 agent 在仓库里翻文件」。
//
// 没接上会话时（聊天窗口还没挂载、插件在编辑器窗口里加载）`studioDispatch` 明确返回失败，
// 让工作台把任务标成「未投递」而不是假装跑起来了。

import { invoke } from "./bridge";
import type { StudioAccept, StudioAssetItem, StudioCastPackResult, StudioProjectPackResult, StudioUploadResult } from "../shared/desktop-messages";

export { studioMediaUrl } from "../shared/studio-media-path";

export interface StudioDispatchInput {
  /** 插件已经拼好的完整任务描述：提示词 + 参数 + 技能 + 素材路径都在这一段里。 */
  text: string;
  /** 用户在工作台里传的参考图：宿主先把它们落成工作区文件，再把路径带进本轮。 */
  mediaPaths?: string[];
}

export interface StudioDispatchResult {
  ok: boolean;
  /** 没发出去的原因（模型未配置、门控被取消、宿主未就绪）。 */
  error?: string;
  /** 成文本模型的整段回复；独立端生字走这里。 */
  reply?: string;
}

export interface StudioAttachResult {
  /** 工作区相对路径，顺序与传入的文件一致。 */
  paths: string[];
  error?: string;
}

type Dispatcher = (input: StudioDispatchInput) => Promise<StudioDispatchResult>;
type Attacher = (files: File[]) => Promise<StudioAttachResult>;

let dispatcher: Dispatcher | null = null;
let attacher: Attacher | null = null;

/**
 * 当前打开的短剧在磁盘上的素材目录名（`名称-id`）。
 *
 * 工作区是所有短剧共用的，素材不按剧分开就会互相覆盖——两部剧的「封面.png」
 * 以前就是同一个文件，后导入的把前一部盖了。打开一部剧时由会话层设置，
 * 下面这些 IPC 自动带上；还没进剧（首页、创作页）时为空，退回老路径。
 */
let dramaScope: string | null = null;

export function setStudioDramaScope(dir: string | null): void {
  dramaScope = dir === null || dir.trim() === "" ? null : dir.trim();
}

export function studioDramaScope(): string | null {
  return dramaScope;
}

/** 给要落盘/按剧扫描的 IPC 补上剧目录。 */
function scoped<T extends object>(payload: T): T & { dramaDir?: string } {
  return dramaScope === null ? payload : { ...payload, dramaDir: dramaScope };
}

/** 由 App 在 `send` 就绪后注册；卸载时传 `null` 收回。 */
export function setStudioDispatcher(fn: Dispatcher | null): void {
  dispatcher = fn;
}

/** 素材落盘：走聊天粘贴附件同一条路（`files:savePaste`），把图存进工作区。 */
export function setStudioAttacher(fn: Attacher | null): void {
  attacher = fn;
}

export function studioDispatchReady(): boolean {
  return dispatcher !== null;
}

export async function studioAttach(files: File[]): Promise<StudioAttachResult> {
  if (!Array.isArray(files) || files.length === 0) return { paths: [] };
  if (attacher === null) return { paths: [], error: "还没接上会话：聊天窗口没就绪" };
  try {
    return await attacher(files);
  } catch (e) {
    return { paths: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 弹系统文件对话框选参考素材；选中的会复制进工作区 `素材/`，回来的 `rel` 可直接带去生成。
 *
 * 取消回 `{ canceled: true, items: [] }` —— 调用方什么都别做，别弹错误。
 */
export async function pickStudioUpload(accept?: StudioAccept): Promise<StudioUploadResult> {
  try {
    return await invoke("studio:pickUpload", scoped(accept === undefined ? {} : { accept }));
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { canceled: false, items: [], failed: [{ path: "", error }] };
  }
}

/**
 * 粘贴 / 拖放进来的文件：剪贴板里的图没有磁盘路径，只能把字节交给主进程。
 *
 * 回来的是同一份 `StudioUploadResult`，所以调用方不用为「对话框选的」和
 * 「动手粘的」写两套处理。读不了或者主进程拒了都走 failed，不抛异常。
 */
export async function importStudioFiles(files: readonly File[], accept?: StudioAccept): Promise<StudioUploadResult> {
  const picked = [...files].slice(0, PASTE_MAX_FILES);
  if (picked.length === 0) return { canceled: false, items: [], failed: [] };
  const payload: { name: string; dataBase64: string }[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const file of picked) {
    try {
      payload.push({ name: pasteNameOf(file), dataBase64: await readAsBase64(file) });
    } catch (e) {
      failed.push({ path: file.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (payload.length === 0) return { canceled: false, items: [], failed };
  try {
    const res = await invoke("studio:importFiles", scoped(accept === undefined ? { files: payload } : { files: payload, accept }));
    return { canceled: false, items: res.items ?? [], failed: [...failed, ...(res.failed ?? [])] };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { canceled: false, items: [], failed: [...failed, { path: "", error }] };
  }
}

/**
 * 工作台自己问一次文本模型：不走用户会话。
 *
 * 适合「改一段稿子」这种单跳任务——不需要 agent 读工作区，也不该为了一次改写
 * 把用户拉进一个会话。模型和密钥都由主进程按「文本」那一档自己挑。
 */
export async function studioChatText(
  messages: { role: "system" | "user" | "assistant"; content: string }[],
): Promise<{ ok: boolean; text: string; error?: string }> {
  try {
    const res = await invoke("studio:chat", { messages });
    return { ok: res.ok, text: res.text ?? "", ...(res.error === undefined ? {} : { error: res.error }) };
  } catch (e) {
    return { ok: false, text: "", error: e instanceof Error ? e.message : String(e) };
  }
}

/** 智能导入：选一个 zip 或文件夹，一次把角色卡建好。取消时 canceled=true。 */
export async function importCastPack(): Promise<StudioCastPackResult> {
  try {
    return await invoke("studio:importCastPack", scoped({}));
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { canceled: false, roles: [], scriptText: null, scriptName: null, warnings: [], error };
  }
}

/** 一次粘贴最多带几个：和主进程那边的上限对齐。 */
const PASTE_MAX_FILES = 12;

function emptyPack(error?: string): StudioProjectPackResult {
  const base: StudioProjectPackResult = {
    canceled: false,
    script: [],
    cover: null,
    castSheet: null,
    roles: [],
    scenes: [],
    props: [],
    style: "",
    styleLabel: "",
    genre: "",
    negative: "",
    warnings: [],
  };
  return error === undefined ? base : { ...base, error };
}

/** 项目包：选一个 zip 或文件夹，剧本/封面/角色/场景/道具/设定一次读进来。 */
export async function importProjectPack(): Promise<StudioProjectPackResult> {
  try {
    return await invoke("studio:importProjectPack", scoped({}));
  } catch (e) {
    return emptyPack(e instanceof Error ? e.message : String(e));
  }
}

/** 拖进输入卡 / 粘进来的 zip：文件没有磁盘路径，字节交给主进程解。 */
export async function importProjectPackFiles(files: readonly File[]): Promise<StudioProjectPackResult> {
  const zips = [...files].filter((f) => /\.zip$/i.test(f.name ?? ""));
  if (zips.length === 0) return emptyPack();
  const payload: { name: string; dataBase64: string }[] = [];
  for (const file of zips.slice(0, 1)) {
    try {
      payload.push({ name: file.name, dataBase64: await readAsBase64(file) });
    } catch (e) {
      return emptyPack(e instanceof Error ? e.message : String(e));
    }
  }
  try {
    return await invoke("studio:importPackFiles", scoped({ files: payload }));
  } catch (e) {
    return emptyPack(e instanceof Error ? e.message : String(e));
  }
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("读不了这个文件"));
    reader.readAsDataURL(file);
  });
}

/** 剪贴板里出来的名字常是 image.png / blob，按类型补个带时间戳的名字，免得互相盖。 */
function pasteNameOf(file: File): string {
  const given = (file.name ?? "").trim();
  const ext = given.includes(".") ? given.slice(given.lastIndexOf(".")) : extOfMime(file.type);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
  const generic = given === "" || given === "blob" || /^image\.\w+$/.test(given);
  if (generic) return `粘贴-${stamp}${ext}`;
  return given;
}

function extOfMime(mime: string): string {
  const t = (mime ?? "").toLowerCase();
  if (t === "image/png") return ".png";
  if (t === "image/jpeg") return ".jpg";
  if (t === "image/webp") return ".webp";
  if (t === "image/gif") return ".gif";
  if (t === "video/mp4") return ".mp4";
  if (t === "video/quicktime") return ".mov";
  if (t === "video/webm") return ".webm";
  if (t === "audio/mpeg") return ".mp3";
  if (t === "audio/wav" || t === "audio/x-wav") return ".wav";
  if (t === "audio/mp4") return ".m4a";
  if (t === "audio/webm") return ".webm";
  if (t === "audio/ogg") return ".ogg";
  return ".bin";
}

/**
 * 资产页：工作区里真实存在的媒体（传进来的 + 生成出来的）。
 *
 * 拉不到就回空数组 —— 资产页显示「还没有」比弹一个错误有用。
 */
export async function fetchStudioAssets(): Promise<StudioAssetItem[]> {
  try {
    const items = await invoke("studio:assets", scoped({}));
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

/**
 * 已存素材在界面上的地址。节点里只存工作区相对路径（localStorage 塞不下图），
 * 预览时按路径拼一个 laji-media:// 地址，大图和视频因此不用经 IPC 搬数据。
 */

export async function studioDispatch(input: StudioDispatchInput): Promise<StudioDispatchResult> {
  const text = String(input?.text ?? "").trim();
  if (text === "") return { ok: false, error: "任务描述是空的" };
  if (dispatcher === null) return { ok: false, error: "还没接上会话：聊天窗口没就绪" };
  const mediaPaths = Array.isArray(input?.mediaPaths) ? input.mediaPaths.filter((p) => typeof p === "string" && p !== "") : [];
  try {
    return await dispatcher({ text, ...(mediaPaths.length ? { mediaPaths } : {}) });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface StudioGenerateInput {
  prompt: string;
  /** 出图、出片还是出音频。省略按出片。 */
  kind?: "image" | "video" | "audio";
  /** 工作台参数里的模型显示名（“Seedance 2.0”），或直接的 provider slug。 */
  model?: string;
  duration?: number;
  resolution?: "480p" | "720p" | "1080p" | "4K";
  /** 用户选的帧率，原样交给主进程：主进程靠它算帧数、封容器。 */
  fps?: number;
  /** 采样步数：草稿 4 步、定稿 8 步。只对本地 ComfyUI 生效。 */
  steps?: number;
  aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
  /** 工作区相对输出路径；省略时由主进程生成到 `产物/` 下。 */
  filename?: string;
  /** 参考素材（工作区相对路径），按 `refMode` 当首帧/尾帧/参考图。 */
  refs?: string[];
  /** 参考模式：首帧/尾帧/全能参考/风格参考。 */
  refMode?: string;
  /** 尾帧图（工作区相对路径或 data URL）：给最后一段收尾用。 */
  lastFrame?: string;
  /** 首帧（workspace 相对路径）：续拍时从这一帧开始，不是「长得像」。 */
  firstFrame?: string;
  /** 调用方生成的 job id：心跳和取消靠它对上号。 */
  jobId?: string;
  /** 上一镜的 jobId：主进程在轮到这一单时抽它的末帧，当本镜起幅。 */
  relayFrom?: string;
}

export interface StudioGenerateOutcome {
  ok: boolean;
  /** 用户自己停的：不是失败，界面不该弹错误。 */
  canceled?: boolean;
  relPath?: string;
  bytes?: number;
  jobId?: string;
  elapsedMs?: number;
  /** 成片实际秒数：显存装不下时请求时长会被砍短。 */
  actualSecs?: number;
  /** 降级说明：本地显存不够时退到 turbo 档这类，成功也要说。 */
  note?: string;
  /** 接力用的末帧：真接上了才有。 */
  relayRel?: string;
  error?: string;
}

/**
 * 现在还在断的生成单 id。
 *
 * 切皮肤 / 回创作台会把心跳订阅断一拍，界面重进对话时用这个问主进程：
 * 真在跑就把卡片继续画成运行中，不在跑了才落成「已中断」。
 */
export async function studioActiveJobs(): Promise<string[]> {
  try {
    const out = await invoke("studio:active", {});
    return Array.isArray(out) ? out.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * 主进程写下的生成结局（jobId → 成片/报错）。
 *
 * 生成是主进程在跑，产物也是它写的；渲染进程一刷新就收不到这次 IPC 的返回值，
 * 只能把记录标成「中断」。重进对话时用它把已经落盘的成片认回来。
 */
export type StudioJobResult = {
  jobId: string;
  ok: boolean;
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  actualSecs?: number;
  note?: string;
  error?: string;
  canceled?: boolean;
  at: number;
};

/** 最近这些单的结局，按时间倒序。拿不到就返回空：认不回来不该把界面拖垮。 */
export async function studioJobResults(): Promise<StudioJobResult[]> {
  try {
    const out = await invoke("studio:results", {});
    if (!Array.isArray(out)) return [];
    return out.filter((r): r is StudioJobResult => r !== null && typeof r === "object" && typeof r.jobId === "string");
  } catch {
    return [];
  }
}

/**
 * 停掉一个正在跑的生成。
 *
 * `canceled: false` 表示这个 job 早就结束了，界面按「已结束」收尾即可，不是错误。
 */
export async function cancelStudioGenerate(jobId: string): Promise<{ ok: boolean; canceled: boolean }> {
  try {
    return await invoke("studio:cancel", { jobId });
  } catch {
    return { ok: false, canceled: false };
  }
}

/** 关键帧一镜的输入：画面描述 + 结尾变了什么（不给 `change` 就只出首帧）。 */
export type StudioKeyframeShot = {
  id: string;
  prompt: string;
  change?: string;
  firstRel?: string;
  lastRel?: string;
};

export type StudioKeyframeOutcome = {
  done: { id: string; firstRel?: string; lastRel?: string }[];
  failed: { id: string; kind: "first" | "last"; error: string }[];
  canceled?: boolean;
};

/**
 * 批量出关键帧。已出过的会被主进程跳过，所以可以反复调，只补缺的那张。
 */
export async function drawStudioKeyframes(input: {
  shots: readonly StudioKeyframeShot[];
  style?: string;
  model?: string;
  resolution?: "480p" | "720p" | "1080p" | "4K";
  aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
  refs?: readonly string[];
  jobId?: string;
}): Promise<StudioKeyframeOutcome> {
  if (input.shots.length === 0) return { done: [], failed: [] };
  try {
    return await invoke("studio:keyframes", {
      shots: input.shots.map((s) => ({
        id: s.id,
        prompt: s.prompt,
        ...(s.change === undefined ? {} : { change: s.change }),
        ...(s.firstRel === undefined ? {} : { firstRel: s.firstRel }),
        ...(s.lastRel === undefined ? {} : { lastRel: s.lastRel }),
      })),
      ...(input.style !== undefined && input.style !== "" ? { style: input.style } : {}),
      ...(input.model !== undefined && input.model !== "" ? { model: input.model } : {}),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(input.aspectRatio === undefined ? {} : { aspectRatio: input.aspectRatio }),
      ...(input.refs === undefined || input.refs.length === 0 ? {} : { refs: [...input.refs] }),
      ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { done: [], failed: input.shots.map((s) => ({ id: s.id, kind: "first" as const, error })) };
  }
}

/**
 * 局部重拍：抽一帧、按指令改、有蒙版就只贴回选区。
 * 回来的 `composedRel` 直接当首帧喂给生成，新产物会落成这一镜的新版本。
 */
export async function reframeStudioShot(input: {
  shotId: string;
  videoRel?: string;
  atSec?: number;
  frameRel?: string;
  instruction: string;
  maskDataUrl?: string;
  model?: string;
  resolution?: "480p" | "720p" | "1080p" | "4K";
  aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
  refs?: readonly string[];
}): Promise<{
  ok: boolean;
  frameRel?: string;
  editedRel?: string;
  composedRel?: string;
  error?: string;
  canceled?: boolean;
}> {
  try {
    const out = await invoke("studio:reframe", {
      shotId: input.shotId,
      instruction: input.instruction,
      ...(input.videoRel === undefined || input.videoRel === "" ? {} : { videoRel: input.videoRel }),
      ...(input.atSec === undefined ? {} : { atSec: input.atSec }),
      ...(input.frameRel === undefined || input.frameRel === "" ? {} : { frameRel: input.frameRel }),
      ...(input.maskDataUrl === undefined || input.maskDataUrl === "" ? {} : { maskDataUrl: input.maskDataUrl }),
      ...(input.model === undefined || input.model === "" ? {} : { model: input.model }),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(input.aspectRatio === undefined ? {} : { aspectRatio: input.aspectRatio }),
      ...(input.refs === undefined || input.refs.length === 0 ? {} : { refs: [...input.refs] }),
    });
    return out ?? { ok: false, error: "局部重拍没回结果" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 把一集的镜头拼成一条成片：镜头顺序由调用方给（分镜表顺序），
 * 没出片的那些传空串或直接不传，主进程会跳过并回报跳了谁。
 */
export async function studioConcat(input: {
  parts: readonly string[];
  /** 和 `parts` 下标对齐的配音路径（`studioTts` 返回的那种）；空串表示这一镜没人说话。 */
  dubs?: readonly string[];
  filename?: string;
  resolution?: string;
  aspectRatio?: string;
}): Promise<{
  ok: boolean;
  relPath?: string;
  bytes?: number;
  parts?: number;
  skipped?: string[];
  note?: string;
  error?: string;
}> {
  try {
    const out = await invoke("studio:concat", {
      parts: [...input.parts],
      ...(input.dubs === undefined ? {} : { dubs: [...input.dubs] }),
      ...(input.filename === undefined || input.filename === "" ? {} : { filename: input.filename }),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(input.aspectRatio === undefined ? {} : { aspectRatio: input.aspectRatio }),
    });
    return out ?? { ok: false, error: "拼接没回结果" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 合成一句台词，落成工作区里的 `配音/<name>.flac`。
 * 和镜头解耦：这句要几秒就几秒，不再受镜头 5 秒的约束。
 */
export async function studioTts(input: {
  text: string;
  /** 角色卡上的声线（工作区相对）。 */
  voiceRel: string;
  name?: string;
  emoText?: string;
  /** 批量合成时保持模型常驻；单独试一句就别开。 */
  unloadModel?: boolean;
}): Promise<{ ok: boolean; relPath?: string; error?: string }> {
  try {
    const out = await invoke("studio:tts", {
      text: input.text,
      voiceRel: input.voiceRel,
      ...(input.name === undefined || input.name === "" ? {} : { name: input.name }),
      ...(input.emoText === undefined || input.emoText === "" ? {} : { emoText: input.emoText }),
      ...(input.unloadModel === true ? { unloadModel: true } : {}),
    });
    return out ?? { ok: false, error: "配音没回结果" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 队列快照：前面还几个、还剩多久。拿不到就当没队列，不影响生成。 */
export async function studioQueueSnapshot(): Promise<{
  running?: string;
  queued: string[];
  etaMs: number | null;
  paused: boolean;
}> {
  try {
    const out = await invoke("studio:queue", {});
    return {
      ...(typeof out?.running === "string" ? { running: out.running } : {}),
      queued: Array.isArray(out?.queued) ? out.queued.filter((id): id is string => typeof id === "string") : [],
      etaMs: typeof out?.etaMs === "number" ? out.etaMs : null,
      paused: out?.paused === true,
    };
  } catch {
    return { queued: [], etaMs: null, paused: false };
  }
}

/**
 * 按住 / 放开队列。
 * 暂停不会打断正在跑的那单（显存没有可抢占的余地），只管后面的单还开不开。
 */
export async function setStudioQueuePaused(action: "pause" | "resume"): Promise<boolean> {
  try {
    const out = await invoke("studio:queue", { action });
    return action === "pause" ? out?.paused !== false : out?.paused === true;
  } catch {
    return false;
  }
}

/**
 * 工作台自己出片：舞台的「生成」走这里，不再 `studioDispatch` 给用户会话。
 *
 * 只是把参数原样交给主进程——不拼提示词、不改写用户的话。
 * 失败一律转成 `{ ok: false, error }`，让舞台能把 provider 的原文显示出来。
 */
export async function studioGenerate(input: StudioGenerateInput): Promise<StudioGenerateOutcome> {
  const prompt = String(input?.prompt ?? "").trim();
  if (prompt === "") return { ok: false, error: "提示词是空的" };
  try {
    return await invoke("studio:generate", scoped({
      prompt,
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.model !== undefined && input.model !== "" ? { model: input.model } : {}),
      ...(typeof input.duration === "number" ? { duration: input.duration } : {}),
      ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
      ...(typeof input.fps === "number" && Number.isFinite(input.fps) ? { fps: input.fps } : {}),
      ...(typeof input.steps === "number" && Number.isFinite(input.steps) ? { steps: input.steps } : {}),
      ...(input.aspectRatio !== undefined ? { aspectRatio: input.aspectRatio } : {}),
      ...(input.filename !== undefined && input.filename !== "" ? { filename: input.filename } : {}),
      ...(Array.isArray(input.refs) && input.refs.length > 0 ? { refs: [...input.refs] } : {}),
      ...(input.refMode !== undefined && input.refMode !== "" ? { refMode: input.refMode } : {}),
      ...(input.lastFrame !== undefined && input.lastFrame !== "" ? { lastFrame: input.lastFrame } : {}),
      ...(input.firstFrame !== undefined && input.firstFrame !== "" ? { firstFrame: input.firstFrame } : {}),
      ...(input.jobId !== undefined && input.jobId !== "" ? { jobId: input.jobId } : {}),
      ...(input.relayFrom !== undefined && input.relayFrom !== "" ? { relayFrom: input.relayFrom } : {}),
    }));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
