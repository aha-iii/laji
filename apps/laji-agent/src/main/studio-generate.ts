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
import { generateMlxVideo, isMlxModel, type MlxEncoder } from "./studio-generate-mlx";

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
  /** 工作台参数里的模型显示名，或直接的 provider slug。 */
  model?: string;
  duration?: number;
  resolution?: "480p" | "720p" | "1080p";
  aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
  /** 参考素材（工作区相对路径）。怎么用由 `refMode` 决定。 */
  refs?: string[];
  /** 节点上选的参考模式：首帧/尾帧进 `frame_images`，其余当参考图。 */
  refMode?: string;
  /** 工作区相对输出路径；省略时落 `产物/studio-<时间戳>.mp4`。 */
  filename?: string;
}

export interface StudioGenerateResult {
  ok: boolean;
  /** 用户点了停止：不是失败，界面不该当错误报。 */
  canceled?: boolean;
  relPath?: string;
  bytes?: number;
  jobId?: string;
  elapsedMs?: number;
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
    if (mediaKindOf(rel) !== "image") {
      return { error: `参考位目前只把图片发给模型，视频/音频还不能当参考：${rel}` };
    }
    const url = await mediaDataUrl(workspace, rel);
    if (url === null) return { error: `参考图读不出来（不存在或超过 4MB）：${rel}` };
    urls.push(url);
  }
  return { urls };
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

  const target = resolveTarget(workspace, params.filename);
  if ("error" in target) return { ok: false, error: target.error };

  // 本地 MLX Serve（`/v1/video/generations`）：同步出片，回来的是 raw 帧要自己封装，
  // 也不需要 OpenRouter 的 key——它就是自己那台机器。
  if (isMlxModel(params.model, env)) {
    const refs = await readRefImages(workspace, params.refs);
    if ("error" in refs) return { ok: false, error: refs.error, elapsedMs: Date.now() - started };
    return generateMlxVideo(
      {
        prompt,
        model: params.model ?? "",
        ...(typeof params.duration === "number" ? { duration: params.duration } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
        ...(refs.urls.length > 0 ? { refs: refs.urls } : {}),
        ...(params.refMode ? { refMode: params.refMode } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
      target,
      env,
      fetchImpl,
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
  const refs = await readRefImages(workspace, params.refs);
  if ("error" in refs) return { ok: false, error: refs.error, elapsedMs: Date.now() - started };
  const refImages = refs.urls;
  if (refImages.length > 0) {
    const mode = (params.refMode ?? "").trim();
    if (mode === "首帧" || mode === "尾帧") {
      body.frame_images = [
        { type: "image_url", image_url: { url: refImages[0] }, frame_type: mode === "首帧" ? "first_frame" : "last_frame" },
      ];
    } else {
      body.input_references = refImages.map((url) => ({ type: "image_url", image_url: { url } }));
    }
  }

  const submit = await fetchImpl(`${base}/api/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch((e: unknown) => e as Error);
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
