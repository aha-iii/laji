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
import type { StudioAccept, StudioAssetItem, StudioUploadResult } from "../shared/desktop-messages";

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
    return await invoke("studio:pickUpload", accept === undefined ? {} : { accept });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { canceled: false, items: [], failed: [{ path: "", error }] };
  }
}

/**
 * 资产页：工作区里真实存在的媒体（传进来的 + 生成出来的）。
 *
 * 拉不到就回空数组 —— 资产页显示「还没有」比弹一个错误有用。
 */
export async function fetchStudioAssets(): Promise<StudioAssetItem[]> {
  try {
    const items = await invoke("studio:assets", {});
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
  /** 工作台参数里的模型显示名（“Seedance 2.0”），或直接的 provider slug。 */
  model?: string;
  duration?: number;
  resolution?: "480p" | "720p" | "1080p";
  aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
  /** 工作区相对输出路径；省略时由主进程生成到 `产物/` 下。 */
  filename?: string;
  /** 参考素材（工作区相对路径），按 `refMode` 当首帧/尾帧/参考图。 */
  refs?: string[];
  /** 参考模式：首帧/尾帧/全能参考/风格参考。 */
  refMode?: string;
  /** 调用方生成的 job id：心跳和取消靠它对上号。 */
  jobId?: string;
}

export interface StudioGenerateOutcome {
  ok: boolean;
  /** 用户自己停的：不是失败，界面不该弹错误。 */
  canceled?: boolean;
  relPath?: string;
  bytes?: number;
  jobId?: string;
  elapsedMs?: number;
  error?: string;
}

/**
 * 停掉一个正在跑的生成。
 *
 * `canceled: false` 表示这个 job 早就结束了，界面按「已结束」收尾即可，不是错误。
 */
export async function cancelStudioGenerate(jobId: string): Promise<{ ok: boolean; canceled: boolean }> {
  try {
    return await invoke("studio:cancel", { jobId });
  } catch (e) {
    return { ok: false, canceled: false };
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
    return await invoke("studio:generate", {
      prompt,
      ...(input.model !== undefined && input.model !== "" ? { model: input.model } : {}),
      ...(typeof input.duration === "number" ? { duration: input.duration } : {}),
      ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
      ...(input.aspectRatio !== undefined ? { aspectRatio: input.aspectRatio } : {}),
      ...(input.filename !== undefined && input.filename !== "" ? { filename: input.filename } : {}),
      ...(Array.isArray(input.refs) && input.refs.length > 0 ? { refs: [...input.refs] } : {}),
      ...(input.refMode !== undefined && input.refMode !== "" ? { refMode: input.refMode } : {}),
      ...(input.jobId !== undefined && input.jobId !== "" ? { jobId: input.jobId } : {}),
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
