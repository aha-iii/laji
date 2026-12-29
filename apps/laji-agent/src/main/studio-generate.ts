// 创造模式的执行嘴（真客户端版）：工作台自己出片，不再把需求转手给用户会话。
//
// 与 `crates/laji-tools/src/generate_video.rs` 打同一个 OpenRouter 异步视频接口：
// 提交 job → 轮询 → 下载 → 落到工作区。区别只在调用方——那条路是模型在工具循环里调，
// 这条是舞台上的「生成」按钮直接调，用户不必先发一条消息、也不必看 agent 在仓库里翻文件。
//
// 模型名指向本机 MLX Serve（`*-MLX-Serve-*`）时不走这里：那条路是同步的、返回 raw 帧，
// 见 `studio-generate-mlx.ts`。
//
// 为什么不复用 daemon：daemon 的 RPC 只有 `ListTools`，没有「执行单个工具」。走它要动
// proto 和两端 stub，而这里全部的逻辑就是一个 HTTP 往返加一次落盘。

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { mediaDataUrl, mediaKindOf } from "./studio-media";
import { studioGenerateImage } from "./studio-generate-image";
import { generateComfyVideo, isComfyModel } from "./studio-generate-comfy";
import { isMlxModel, type MlxEncoder } from "./studio-generate-mlx";
import { generateMlxVideoSegmented } from "./studio-generate-segment";
import { mlxFetch, type MlxHttp } from "./mlx-http";

const DEFAULT_BASE = "https://openrouter.ai";
const POLL_MS = 5_000;
const TIMEOUT_MS = 10 * 60_000;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

/** 工作台里显示的名字 → provider 的 model slug。含 `/` 的值按 slug 原样使用。 */
const MODEL_SLUGS: Record<string, string> = {
  "seedance 2.0": "bytedance/seedance-2.0-fast",
  "seedance 2.0 fast": "bytedance/seedance-2.0-fast",
  "seedance 2": "bytedance/seedance-2.0-fast",
  "seedance 1.0": "bytedance/seedance-1.0-pro",
};

export interface StudioGenerateParams {
  prompt: string;
  /** 出图还是出片。省略时按出片处理：老调用方和旧记录都不用改。 */
  /** 出什么：出图、出片，或音频（音频暂时没有模型，入口会直接拒）。 */
  kind?: "image" | "video" | "audio";
  /** 工作台参数里的模型显示名，或直接的 provider slug。 */
  model?: string;
  duration?: number;
  resolution?: "480p" | "720p" | "1080p" | "4K";
  /** 用户选的帧率。界面上改了就得真发下去，慢是用户自己的选择。 */
  fps?: number;
  /** 采样步数：草稿 4 步、定稿 8 步。只对本地 ComfyUI 有意义。 */
  steps?: number;
  aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
  /** 参考素材（工作区相对路径）。怎么用由 `refMode` 决定。 */
  refs?: string[];
  /** 节点上选的参考模式：首帧/尾帧进 `frame_images`，其余当参考图。 */
  refMode?: string;
  /** 尾帧图（关键帧驱动的最后一段用）：让这一镜收在指定画面上。 */
  lastFrame?: string;
  /** 首帧，workspace 相对路径：ComfyUI 那条接节点的 `first_frame` 口，续拍从这里接上。 */
  firstFrame?: string;
  /**
   * 接力帧（上一镜真实末帧，工作区相对路径）：由主进程在轮到这一单时抽好再塞进来。
   * 它抢的正是「从哪一帧开始」这个位置，所以优先于本镜自己的首帧。
   */
  relayFrame?: string;
  /** 工作区相对输出路径；省略时落 `产物/studio-<时间戳>.mp4`。 */
  filename?: string;
  /** 当前短剧的素材目录名（名称-id）：产物落到 `产物/<它>/`，不和别的剧混在一起。 */
  dramaDir?: string;
}

/**
 * 让接力帧抢帧位。
 *
 * 帧位本来就是 `refs[0]`（`refMode` 取首帧/尾帧时）。接力帧顶掉它，后面几张人物的
 * 编号一个都不动；本来没有帧位就插到最前，同时把模式切成「首帧」——新插入的这张
 * 落回帧位，人物的编号同样不动。编号一动，提示词里的「参考图1」就指向别人了。
 */
function withRelayFrame(
  refs: readonly string[] | undefined,
  refMode: string | undefined,
  relayFrame: string | undefined,
): { refs: string[]; refMode: string } | undefined {
  const relay = (relayFrame ?? "").trim();
  if (relay === "") return undefined;
  const list = refs ?? [];
  const mode = (refMode ?? "").trim();
  const hasSlot = mode === "首帧" || mode === "尾帧";
  return { refs: hasSlot ? [relay, ...list.slice(1)] : [relay, ...list], refMode: "首帧" };
}

export interface StudioGenerateResult {
  ok: boolean;
  /** 用户点了停止：不是失败，界面不该当错误报。 */
  canceled?: boolean;
  relPath?: string;
  bytes?: number;
  jobId?: string;
  elapsedMs?: number;
  /** 成片真实秒数：显存装不下时请求时长会被砍短，界面照这个显示。 */
  actualSecs?: number;
  /** 降级说明（例如显存不够退到了 turbo 档）：成功也要照实告诉用户。 */
  note?: string;
  /** 失败原因：provider 原文优先，其次是本地缺配置的说明。 */
  error?: string;
}

interface VideoJob {
  id?: string;
  status?: string;
  unsigned_urls?: string[];
  urls?: string[];
  error?: unknown;
}

function baseUrl(env: NodeJS.ProcessEnv): string {
  const raw = (env.LAJI_OPENROUTER_BASE_URL ?? env.OPENROUTER_BASE_URL ?? "").trim();
  const base = raw === "" ? DEFAULT_BASE : raw;
  return base.replace(/\/+$/, "");
}

function apiKey(env: NodeJS.ProcessEnv): string | null {
  const key = (env.OPENROUTER_API_KEY ?? "").trim();
  return key === "" ? null : key;
}

/** 工作台参数 → provider slug。认不出来就明确拒绝，不拿一个猜的名字去打请求。 */
function resolveModel(requested: string | undefined, env: NodeJS.ProcessEnv): { slug?: string; error?: string } {
  const wanted = (requested ?? "").trim();
  if (wanted === "") {
    const fallback = (env.LAJI_VIDEO_MODEL ?? "").trim();
    return fallback === "" ? { error: "没有指定视频模型" } : { slug: fallback };
  }
  if (wanted.includes("/")) return { slug: wanted };
  const slug = MODEL_SLUGS[wanted.toLowerCase()];
  if (slug === undefined) {
    const known = Object.keys(MODEL_SLUGS).join("、");
    return { error: `认不出视频模型「${wanted}」，可用的有：${known}，或直接填 provider slug` };
  }
  return { slug };
}

/** 输出路径必须落在工作区里：拒绝绝对路径和任何 `..` 段。 */
function resolveTarget(workspace: string, filename: string | undefined): { rel: string; abs: string } | { error: string } {
  const raw = (filename ?? "").trim() || `产物/studio-${Date.now().toString(36)}.mp4`;
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.split("/").some((seg) => seg === "..")) {
    return { error: `输出路径不能跳出工作区：${raw}` };
  }
  const rel = normalized.endsWith(".mp4") ? normalized : `${normalized}.mp4`;
  return { rel, abs: path.join(workspace, rel) };
}

function errorText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function readJob(res: Response): Promise<VideoJob> {
  const body = (await res.json().catch(() => ({}))) as VideoJob;
  return body ?? {};
}

/**
 * 参考素材读成 data URL：provider 只收 URL，本地绝对路径一出这台机器就失效。
 *
 * 视频节点的参考位也能选视频了，但生成接口这侧只把图片当首帧/参考图；
 * 把 mp4 塞进去只会换来一段读不懂的 400，所以在这里就拒。
 */
async function readRefImages(
  workspace: string,
  refs: string[] | undefined,
): Promise<{ urls: string[] } | { error: string }> {
  const urls: string[] = [];
  for (const rel of refs ?? []) {
    if (typeof rel !== "string" || rel === "") continue;
    // 声线也在这个列表里混着走；这条通道不收音频，跳过而不是把整片报成失败。
    const kind = mediaKindOf(rel);
    if (kind === "video") return { error: `当前参考图通道只把图片发给模型，请移除视频：${rel}` };
    if (kind !== "image") continue;
    const url = await mediaDataUrl(workspace, rel);
    if (url === null) return { error: `参考图读不出来（不存在或超过 4MB）：${rel}` };
    urls.push(url);
  }
  return { urls };
}

/** 参考素材按类型分拨：图片给参考图槽，音频给声线槽。 */
async function readRefMedia(
  workspace: string,
  refs: string[] | undefined,
): Promise<{ images: string[]; audios: string[] } | { error: string }> {
  const images: string[] = [];
  const audios: string[] = [];
  for (const rel of refs ?? []) {
    if (typeof rel !== "string" || rel === "") continue;
    const kind = mediaKindOf(rel);
    if (kind !== "image" && kind !== "audio") continue;
    const url = await mediaDataUrl(workspace, rel);
    if (url === null) return { error: `参考素材读不出来（不存在或超过 4MB）：${rel}` };
    (kind === "image" ? images : audios).push(url);
  }
  return { images, audios };
}

/**
 * 跑完一个视频 job。调用方（IPC handler）负责给 workspace 和 env，
 * 这样单测可以直接喂临时目录和假 fetch。
 */
export async function studioGenerate(
  workspace: string,
  params: StudioGenerateParams,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  encode?: MlxEncoder,
  /** 界面上的「停止」：abort 后请求/轮询立刻退出，已经落盘的产物不动。 */
  signal?: AbortSignal,
): Promise<StudioGenerateResult> {
  const started = Date.now();
  const prompt = String(params?.prompt ?? "").trim();
  if (prompt === "") return { ok: false, error: "提示词是空的" };

  // 音频还没有任何模型：别让它掉进下面出片那条路，用视频模型出一段无声 mp4 更迷惑。
  if (params.kind === "audio") {
    return { ok: false, error: "还没接音频生成模型：先在画布上用出图或出片", elapsedMs: Date.now() - started };
  }

  // 图片是一次请求就回来的同步接口，和下面那条「提交 job → 轮询 → 下载」不是一回事，
  // 所以直接分出去：这里只管出片，出图见 `studio-generate-image.ts`。
  if (params.kind === "image") {
    return studioGenerateImage(
      workspace,
      {
        prompt,
        ...(params.model === undefined ? {} : { model: params.model }),
        ...(params.resolution === undefined ? {} : { resolution: params.resolution }),
        ...(params.aspectRatio === undefined ? {} : { aspectRatio: params.aspectRatio }),
        ...(params.refs === undefined ? {} : { refs: params.refs }),
        ...(params.filename === undefined ? {} : { filename: params.filename }),
      },
      env,
      fetchImpl,
      signal,
    );
  }

  const target = resolveTarget(workspace, params.filename);
  if ("error" in target) return { ok: false, error: target.error };

  // ComfyUI 那条：多图参考 + 原生音轨，靠节点图出片。比 MLX 慢，但才做得到「几个人各对各的脸」。
  if (isComfyModel(params.model, env)) {
    const media = await readRefMedia(workspace, params.refs);
    if ("error" in media) return { ok: false, error: media.error, elapsedMs: Date.now() - started };
    /* 首帧走节点自己的 `first_frame` 口，和参考图不是一回事：读不出来就报错，
       不能悄悄退成「没首帧」——那样片子看着正常，开头却根本没接上上一镜。 */
    /* 接力帧优先：上一镜真实末帧才是这一镜的起幅，本镜首帧退成参考（编号不动）。 */
    const firstRel = (params.relayFrame ?? "").trim() !== "" ? params.relayFrame : params.firstFrame;
    const firstMedia =
      typeof firstRel === "string" && firstRel !== ""
        ? await readRefImages(workspace, [firstRel])
        : undefined;
    if (firstMedia !== undefined && "error" in firstMedia) {
      return { ok: false, error: firstMedia.error, elapsedMs: Date.now() - started };
    }
    const firstFrame = firstMedia !== undefined && !("error" in firstMedia) ? firstMedia.urls[0] : undefined;
    /* 末帧同理：给了就是 FL2VA，镜尾也能钉住。 */
    const lastMedia =
      typeof params.lastFrame === "string" && params.lastFrame !== ""
        ? await readRefImages(workspace, [params.lastFrame])
        : undefined;
    if (lastMedia !== undefined && "error" in lastMedia) {
      return { ok: false, error: lastMedia.error, elapsedMs: Date.now() - started };
    }
    const lastFrame = lastMedia !== undefined && !("error" in lastMedia) ? lastMedia.urls[0] : undefined;
    return generateComfyVideo(
      {
        prompt,
        ...(firstFrame === undefined ? {} : { firstFrame }),
        ...(lastFrame === undefined ? {} : { lastFrame }),
        ...(media.images.length > 0 ? { refs: media.images } : {}),
        ...(media.audios.length > 0 ? { voices: media.audios } : {}),
        ...(typeof params.duration === "number" ? { duration: params.duration } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        ...(typeof params.fps === "number" && Number.isFinite(params.fps) ? { fps: params.fps } : {}),
        ...(typeof params.steps === "number" && Number.isFinite(params.steps) ? { steps: params.steps } : {}),
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
      target,
      env,
    );
  }

  // 本地 MLX Serve（`/v1/video/generations`）：同步出片，回来的是 raw 帧要自己封装，
  // 也不需要 OpenRouter 的 key——它就是自己那台机器。
  if (isMlxModel(params.model, env)) {
    const relayed = withRelayFrame(params.refs, params.refMode, params.relayFrame);
    const refs = await readRefImages(workspace, relayed?.refs ?? params.refs);
    if ("error" in refs) return { ok: false, error: refs.error, elapsedMs: Date.now() - started };
    // 本地模型只回一次、而且要先算完：别用 `fetch`（默认 5 分钟收不到响应头就断）。
    const http = fetchImpl === fetch ? mlxFetch : (fetchImpl as unknown as MlxHttp);
    // 超长时长在这里自动拆段续拍，装载得下时它内部就是直那一刻（不多花时间）。
    return generateMlxVideoSegmented(
      {
        prompt,
        model: params.model ?? "",
        ...(typeof params.duration === "number" ? { duration: params.duration } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
        ...(refs.urls.length > 0 ? { refs: refs.urls } : {}),
        ...(relayed?.refMode !== undefined
          ? { refMode: relayed.refMode }
          : params.refMode
            ? { refMode: params.refMode }
            : {}),
        ...(typeof params.lastFrame === "string" && params.lastFrame !== "" ? { lastFrame: params.lastFrame } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
      target,
      env,
      http,
      encode,
    );
  }

  const key = apiKey(env);
  if (key === null) {
    return { ok: false, error: "没有 OpenRouter API Key：在设置里填好，或设置环境变量 OPENROUTER_API_KEY" };
  }
  const model = resolveModel(params.model, env);
  if (model.slug === undefined) return { ok: false, error: model.error ?? "没有指定视频模型" };

  const base = baseUrl(env);
  const body: Record<string, unknown> = { model: model.slug, prompt };
  if (typeof params.duration === "number" && Number.isFinite(params.duration)) body.duration = params.duration;
  if (params.resolution) body.resolution = params.resolution;
  if (params.aspectRatio) body.aspect_ratio = params.aspectRatio;

  // 参考图只在本地文件里，provider 只收 URL —— 所以这里读成 data URL 再发。
  const relayed = withRelayFrame(params.refs, params.refMode, params.relayFrame);
  const refs = await readRefImages(workspace, relayed?.refs ?? params.refs);
  if ("error" in refs) return { ok: false, error: refs.error, elapsedMs: Date.now() - started };
  const refImages = refs.urls;
  // 首帧锁住片头，剩下的参考（人物定妆）照样发。
  // 只发首帧：第 0 帧对了，人后面自己变；只发参考：人不乱跑但片头不是这张画面。
  if (refImages.length > 0) {
    const mode = (relayed?.refMode ?? params.refMode ?? "").trim();
    if (mode === "首帧" || mode === "尾帧") {
      body.frame_images = [
        { type: "image_url", image_url: { url: refImages[0] }, frame_type: mode === "首帧" ? "first_frame" : "last_frame" },
      ];
      const rest = refImages.slice(1);
      if (rest.length > 0) {
        body.input_references = rest.map((url) => ({ type: "image_url", image_url: { url } }));
      }
    } else {
      body.input_references = refImages.map((url) => ({ type: "image_url", image_url: { url } }));
    }
  }

  const post = (payload: Record<string, unknown>) =>
    fetchImpl(`${base}/api/v1/videos`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch((e: unknown) => e as Error);

  let submit = await post(body);
  // 首帧和参考同时发是个组合字段，provider 不认就退回只发首帧：片子能出比参数漂亮更要紧。
  if (!(submit instanceof Error) && !submit.ok && body.frame_images !== undefined && body.input_references !== undefined) {
    const onlyFrame: Record<string, unknown> = { ...body };
    delete onlyFrame.input_references;
    submit = await post(onlyFrame);
  }
  if (submit instanceof Error) {
    return { ok: false, error: `提交失败：${submit.message}`, elapsedMs: Date.now() - started };
  }
  if (!submit.ok) {
    const text = await submit.text().catch(() => "");
    return { ok: false, error: `提交被拒（HTTP ${submit.status}）：${text.slice(0, 500)}`, elapsedMs: Date.now() - started };
  }

  const created = await readJob(submit);
  const jobId = typeof created.id === "string" ? created.id : "";
  if (jobId === "") return { ok: false, error: "提交成功但没拿到 job id", elapsedMs: Date.now() - started };

  // 轮询到终态。status=completed 才算成；failed / cancelled / error 一律带原文返回。
  let queued = false;
  while (Date.now() - started < TIMEOUT_MS) {
    if (signal?.aborted === true) {
      return { ok: false, canceled: true, jobId, error: "已取消", elapsedMs: Date.now() - started };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const poll = await fetchImpl(`${base}/api/v1/videos/${encodeURIComponent(jobId)}`, {
      headers: { Authorization: `Bearer ${key}` },
    }).catch((e: unknown) => e as Error);
    if (poll instanceof Error) continue;
    if (!poll.ok) {
      if (poll.status === 404) continue;
      const text = await poll.text().catch(() => "");
      return { ok: false, jobId, error: `查询失败（HTTP ${poll.status}）：${text.slice(0, 300)}`, elapsedMs: Date.now() - started };
    }

    const job = await readJob(poll);
    const status = (job.status ?? "").toLowerCase();
    if (status === "completed" || status === "succeeded") {
      const urls = [...(job.unsigned_urls ?? []), ...(job.urls ?? [])].filter((u) => typeof u === "string" && u !== "");
      const url = urls[0];
      if (url === undefined) {
        return { ok: false, jobId, error: "任务完成但没有返回视频地址", elapsedMs: Date.now() - started };
      }
      const file = await fetchImpl(url).catch((e: unknown) => e as Error);
      if (file instanceof Error) {
        return { ok: false, jobId, error: `下载失败：${file.message}`, elapsedMs: Date.now() - started };
      }
      if (!file.ok) {
        return { ok: false, jobId, error: `下载失败（HTTP ${file.status}）`, elapsedMs: Date.now() - started };
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.byteLength === 0) {
        return { ok: false, jobId, error: "下载到的是空文件", elapsedMs: Date.now() - started };
      }
      if (bytes.byteLength > MAX_VIDEO_BYTES) {
        return { ok: false, jobId, error: `产物过大（${Math.round(bytes.byteLength / 1048576)}MB）`, elapsedMs: Date.now() - started };
      }
      await mkdir(path.dirname(target.abs), { recursive: true });
      await writeFile(target.abs, bytes);
      return { ok: true, relPath: target.rel, bytes: bytes.byteLength, jobId, elapsedMs: Date.now() - started };
    }

    if (status === "failed" || status === "cancelled" || status === "canceled" || status === "error") {
      const detail = errorText(job.error ?? status);
      return { ok: false, jobId, error: `生成失败：${detail.slice(0, 400)}`, elapsedMs: Date.now() - started };
    }
    queued = queued || status === "queued" || status === "pending";
  }

  const phase = queued ? "一直在排队" : "没等到完成";
  return { ok: false, jobId, error: `超时：${Math.round((Date.now() - started) / 1000)}s ${phase}`, elapsedMs: Date.now() - started };
}
