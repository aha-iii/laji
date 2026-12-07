// 创造模式的生图嘴：和出片那条一样由工作台自己调，只是打的是图片接口。
//
// 用的是 OpenRouter 的 `POST /api/v1/images`（和出片同一个 `OPENROUTER_API_KEY`）：
// 同步一次往返就回图，不需要提交 job + 轮询。`crates/laji-tools/src/generate_image.rs`
// 那条打的是 OpenAI 官方 `/v1/images/generations`，走的是模型工具循环，和这里互不影响。
//
// 参考图通过 `input_references` 送进去（provider 只认 URL，本地绝对路径一出这台机器
// 就失效，所以统一转 data URL，和出片那条用的是同一个 `mediaDataUrl`）。

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { mlxAuthHeaders, mlxHeaders, mlxImageEditsEndpoint, mlxImageEndpoint, mlxSizeFor } from "./studio-generate-mlx";
import { mlxFetch, mlxRefusal, type MlxHttp, type MlxInit } from "./mlx-http";
import { studioModelCaps } from "../shared/studio-model-caps";
import { mediaDataUrl, mediaKindOf } from "./studio-media";

function blobOfDataUrl(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  const head = comma < 0 ? "" : dataUrl.slice(0, comma);
  const mime = /:(.*?)[;,]/.exec(head)?.[1] ?? "image/png";
  const payload = comma < 0 ? dataUrl : dataUrl.slice(comma + 1);
  const buf = head.includes(";base64") ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload));
  return new Blob([buf], { type: mime });
}

const DEFAULT_BASE = "https://openrouter.ai";
const TIMEOUT_MS = 5 * 60_000;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

/**
 * 工作台里显示的名字 → OpenRouter 图片模型 slug。
 *
 * 值都是真在模型列表里的 slug；含 `/` 的输入按 slug 原样使用，方便自己填新模型。
 */
const MODEL_SLUGS: Record<string, string> = {
  "gpt-image 1": "openai/gpt-image-1",
  "openai gpt-image 1": "openai/gpt-image-1",
  "seedream 4.5": "bytedance-seed/seedream-4.5",
  "seedream 4": "bytedance-seed/seedream-4.5",
  "gemini 2.5 flash image": "google/gemini-2.5-flash-image",
  "recraft v3": "recraft/recraft-v3",
};

/**
 * 每个 slug 真吃什么参数。接口对不认的键是硬拒（400），不是静默忽略，所以
 * 只有列在这里的模型才发 `resolution` / `aspect_ratio`；自己填的陌生 slug 一律按最小请求打。
 * 值取自 `GET /api/v1/images/models/<slug>/endpoints` 的 `supported_parameters`。
 */
interface ModelCaps {
  /** 尺寸分档（小→大）。不列表示这个模型不吃 `resolution`，比如 gpt-image 按 token 计价。 */
  resolutions?: string[];
  /** 比例允许值。没写 `auto` 的模型就别退回 auto，直接不送。 */
  ratios?: string[];
  /** 吃 `quality`（low/medium/high）。gpt-image 没尺寸档，用它接住分辨率选项。 */
  quality?: boolean;
}

const MODEL_CAPS: Record<string, ModelCaps> = {
  "openai/gpt-image-1": { quality: true, ratios: ["1:1", "3:2", "2:3", "auto"] },
  "bytedance-seed/seedream-4.5": {
    resolutions: ["1K", "2K", "4K"],
    ratios: ["1:1", "1:2", "2:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "auto"],
  },
  "google/gemini-2.5-flash-image": {
    ratios: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
  },
  "recraft/recraft-v3": {
    ratios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:1", "1:2", "3:2", "2:3", "5:4", "4:5", "auto"],
  },
};

/** 接口归一化的分档，由小到大，用来给模型不认的档位找最近的。 */
/**
 * 本机 MLX Serve 出的图（Qwen-Image）。界面上那一条走这里的别名，
 * 名字自带 `-MLX-Serve-` 的值也原样当模型 id——本地不需要 key，不该被拖到云端。
 */
const LOCAL_IMAGE_ALIASES: Record<string, string> = {
  "本地 · qwen-image（mlx）": "Qwen-Image-2.1-MLX-Serve-4bit",
  "qwen-image": "Qwen-Image-2.1-MLX-Serve-4bit",
  "qwen image": "Qwen-Image-2.1-MLX-Serve-4bit",
  "qwen-image 2.1": "Qwen-Image-2.1-MLX-Serve-4bit",
};
const LOCAL_IMAGE_MARK = /-mlx-serve-/i;

/** 这个值指本机 MLX Serve 吗？指就返回它的模型 id。 */
export function localImageModelId(requested: string | undefined): string | null {
  const name = (requested ?? "").trim();
  if (name === "") return null;
  if (LOCAL_IMAGE_MARK.test(name)) return name;
  return LOCAL_IMAGE_ALIASES[name.toLowerCase()] ?? null;
}

/** 本地出图纯算力：720P 二十来秒，4K 十几分钟，所以给的比云端宽。 */
const LOCAL_TIMEOUT_MS = 30 * 60_000;

/**
 * 本机出图：一次往返回 b64 PNG，不轮询、不要 key。
 * 0 张参考走 `/v1/images/generations`，带参考就换 `/v1/images/edits`（multipart，可多张）。
 */
async function localImage(
  workspace: string,
  params: StudioImageParams,
  prompt: string,
  modelId: string,
  env: NodeJS.ProcessEnv,
  http: MlxHttp,
  signal: AbortSignal | undefined,
  started: number,
): Promise<StudioImageResult> {
  const failed = (error: string) => ({ ok: false, error, elapsedMs: Date.now() - started });
  const refRels = (params.refs ?? []).map((rel) => rel.trim()).filter((rel) => rel !== "");
  // 能力表说了算：模型不吃参考就先拦下，比送过去等引擎回解码错误清楚。
  const refCaps = studioModelCaps(modelId)?.refs ?? null;
  if (refRels.length > 0) {
    if (refCaps === null) return failed("这个模型不吃参考图：先去掉参考位，或换成支持图生图的模型");
    if (refRels.length > refCaps.max) return failed(`这个模型最多 ${refCaps.max} 张参考图，现在给了 ${refRels.length} 张`);
  }
  const [width, height] = mlxSizeFor(params.resolution, params.aspectRatio, [1024, 1024]);
  const gate = withDeadline(signal, LOCAL_TIMEOUT_MS);
  try {
    let url = mlxImageEndpoint(env);
    let init: MlxInit = {
      method: "POST",
      headers: mlxHeaders(env),
      body: JSON.stringify({ model: modelId, prompt, size: `${width}x${height}`, n: 1 }),
    };
    if (refRels.length > 0) {
      // 有参考图就换 multipart 的 edits 入口；content-type 不能手写，boundary 得 fetch 自己生成。
      const form = new FormData();
      form.append("model", modelId);
      form.append("prompt", prompt);
      form.append("size", `${width}x${height}`);
      form.append("n", "1");
      for (const rel of refRels) {
        const dataUrl = await mediaDataUrl(workspace, rel);
        if (dataUrl === null) return failed(`读不到参考图：${rel}`);
        form.append("image", blobOfDataUrl(dataUrl), path.basename(rel));
      }
      url = mlxImageEditsEndpoint(env);
      init = { method: "POST", headers: mlxAuthHeaders(env), body: form };
    }
    const res = await http(url, { ...init, signal: gate.signal });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 800);
      return {
        ok: false,
        error: mlxRefusal(res.status, text === "" ? "没有响应体" : text),
        elapsedMs: Date.now() - started,
      };
    }
    const body = (await res.json().catch(() => ({}))) as ImageResponse;
    const item = firstImage(body);
    if (item === null) {
      return { ok: false, error: "本机服务没回图：响应里既没有 data 也没有 images", elapsedMs: Date.now() - started };
    }
    let bytes: Buffer;
    if (typeof item.b64_json === "string" && item.b64_json !== "") {
      bytes = Buffer.from(item.b64_json, "base64");
    } else if (typeof item.url === "string" && item.url !== "") {
      // 本机服务回的 url 可能是相对的（挂在自己那几个目录下），拼回 base 再下。
      const href = item.url.startsWith("http") ? item.url : `${mlxImageEndpoint(env).replace(/\/images\/[a-z]+$/, "")}${item.url}`;
      const dl = await http(href, { method: "GET", signal: gate.signal });
      if (!dl.ok) return { ok: false, error: `下载图片失败 HTTP ${dl.status}`, elapsedMs: Date.now() - started };
      bytes = Buffer.from(await dl.arrayBuffer());
    } else {
      return { ok: false, error: "本机服务回的图既没有 b64_json 也没有 url", elapsedMs: Date.now() - started };
    }
    if (bytes.length === 0) return { ok: false, error: "本机服务回的 base64 解不出图", elapsedMs: Date.now() - started };
    if (bytes.length > MAX_IMAGE_BYTES) {
      return { ok: false, error: `图片太大（${bytes.length} 字节），超过上限`, elapsedMs: Date.now() - started };
    }

    const ext = EXT_BY_MIME[(item.media_type ?? "").trim().toLowerCase()] ?? "png";
    const target = resolveTarget(workspace, params.filename, ext);
    if ("error" in target) return { ok: false, error: target.error, elapsedMs: Date.now() - started };
    await mkdir(path.dirname(target.abs), { recursive: true });
    await writeFile(target.abs, bytes);
    return { ok: true, relPath: target.rel, bytes: bytes.length, elapsedMs: Date.now() - started };
  } catch (e) {
    if (signal?.aborted === true) return { ok: false, canceled: true, elapsedMs: Date.now() - started };
    if (gate.timedOut()) {
      return { ok: false, error: `本机出图超时（${Math.round(LOCAL_TIMEOUT_MS / 60_000)} 分钟）`, elapsedMs: Date.now() - started };
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e), elapsedMs: Date.now() - started };
  } finally {
    gate.done();
  }
}

const TIER_ORDER = ["512", "768", "1K", "1.5K", "2K", "4K"];

/** `media_type` → 落盘扩展名。接口不回 media_type 时按 png 存。 */
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

export interface StudioImageParams {
  prompt: string;
  /** 工作台参数里的模型显示名，或直接的 provider slug。 */
  model?: string;
  /** 工作台的分辨率口径（480p / 720p / 1080p / 4K），翻成 provider 的分档。 */
  resolution?: string;
  aspectRatio?: string;
  /** 参考图（工作区相对路径）：当 `input_references` 送进去。 */
  refs?: string[];
  /** 工作区相对输出路径；省略时落 `产物/studio-<时间戳>.png`。 */
  filename?: string;
}

export interface StudioImageResult {
  ok: boolean;
  /** 用户点了停止：不是失败，界面不该当错误报。 */
  canceled?: boolean;
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  error?: string;
}

interface ImageItem {
  b64_json?: string;
  url?: string;
  media_type?: string;
}

interface ImageResponse {
  data?: ImageItem[];
  images?: ImageItem[];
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
    const fallback = (env.LAJI_IMAGE_MODEL ?? "").trim();
    return fallback === "" ? { error: "没有指定图片模型" } : { slug: fallback };
  }
  if (wanted.includes("/")) return { slug: wanted };
  const slug = MODEL_SLUGS[wanted.toLowerCase()];
  if (slug === undefined) {
    const known = Object.keys(MODEL_SLUGS).join("、");
    return { error: `认不出图片模型「${wanted}」，可用的有：${known}，或直接填 provider slug` };
  }
  return { slug };
}

/**
 * 工作台的 `720p` 口径 → provider 的尺寸分档（它按分档出图，不按像素）。
 * 模型不吃这个参数、或者不认这一档时按最近的档落下：`480p` 在 Seedream 上只有 1K 可选。
 */
function resolutionTier(resolution: string | undefined, caps: ModelCaps | undefined): string | undefined {
  const tiers = caps?.resolutions;
  if (tiers === undefined || tiers.length === 0) return undefined;
  const res = (resolution ?? "").trim().toLowerCase();
  if (res === "") return undefined;
  const wanted = res.startsWith("4k")
    ? "4K"
    : res.startsWith("1080")
      ? "2K"
      : res.startsWith("720")
        ? "1K"
        : res.startsWith("480")
          ? "768"
          : undefined;
  if (wanted === undefined) return undefined;
  if (tiers.includes(wanted)) return wanted;
  const limit = TIER_ORDER.indexOf(wanted);
  const notBigger = tiers.filter((tier) => TIER_ORDER.indexOf(tier) <= limit);
  if (notBigger.length > 0) return notBigger[notBigger.length - 1];
  return tiers[0];
}

/** 没有尺寸档但有 `quality` 的模型：用画质档接住工作台的分辨率选项，不让它变成空选项。 */
function qualityParam(resolution: string | undefined, caps: ModelCaps | undefined): string | undefined {
  if (caps?.quality !== true) return undefined;
  const res = (resolution ?? "").trim().toLowerCase();
  if (res === "") return undefined;
  if (res.startsWith("480")) return "low";
  if (res.startsWith("720")) return "medium";
  if (res.startsWith("1080") || res.startsWith("4k")) return "high";
  return undefined;
}

/** 比例不在模型允许值里就别硬塞：能退 `auto` 就退，不能就干脆不传，让 provider 自己定。 */
function aspectParam(aspectRatio: string | undefined, caps: ModelCaps | undefined): string | undefined {
  const aspect = (aspectRatio ?? "").trim();
  const allowed = caps?.ratios;
  if (aspect === "" || allowed === undefined) return undefined;
  if (allowed.includes(aspect)) return aspect;
  return allowed.includes("auto") ? "auto" : undefined;
}

/** 输出路径必须落在工作区里：拒绝绝对路径和任何 `..` 段。 */
function resolveTarget(
  workspace: string,
  filename: string | undefined,
  ext: string,
): { rel: string; abs: string } | { error: string } {
  const raw = (filename ?? "").trim() || `产物/studio-${Date.now().toString(36)}.${ext}`;
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.split("/").some((seg) => seg === "..")) {
    return { error: `输出路径不能跳出工作区：${raw}` };
  }
  const lower = normalized.toLowerCase();
  const hasKnownExt = Object.keys(EXT_BY_MIME).some((mime) => lower.endsWith(`.${EXT_BY_MIME[mime]}`));
  // 调用方给的路径已经有图片扩展名就照用；否则补 provider 回来的那个。
  return hasKnownExt
    ? { rel: normalized, abs: path.join(workspace, normalized) }
    : { rel: `${normalized}.${ext}`, abs: path.join(workspace, `${normalized}.${ext}`) };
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

/**
 * 参考图读成 data URL。生图这侧只收图片：把 mp4 当参考图塞进去只会换来一段
 * 读不懂的 400，所以在这里就拒，和出片那条保持同一个口径。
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

/** 外部 signal + 自己的超时合成一个：谁先到都算中止，但两者要能分开报。 */
function withDeadline(signal: AbortSignal | undefined, ms: number): {
  signal: AbortSignal;
  timedOut: () => boolean;
  done: () => void;
} {
  const ctrl = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    ctrl.abort();
  }, ms);
  const onAbort = (): void => ctrl.abort();
  // 调之前就已经被叫停（排队中点的停止）：listener 不会再触发，得主动补一下。
  if (signal?.aborted === true) ctrl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ctrl.signal,
    timedOut: () => fired,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * 从响应里抠出第一张图：`data[]` 是 OpenRouter/OpenAI 的形态，个别兼容端点回 `images[]`。
 * 字段两种都认（`b64_json` 内联 / `url` 让下载），别只押一种。
 */
function firstImage(body: ImageResponse): ImageItem | null {
  const list = Array.isArray(body.data) ? body.data : Array.isArray(body.images) ? body.images : [];
  const hit = list.find((item) => item !== null && typeof item === "object");
  return hit ?? null;
}

/**
 * 出一张图。调用方（IPC handler）负责给 workspace 和 env，
 * 这样单测可以直接喂临时目录和假 fetch。
 */
export async function studioGenerateImage(
  workspace: string,
  params: StudioImageParams,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  /** 界面上的「停止」：abort 后请求立刻退出，已经落盘的产物不动。 */
  signal?: AbortSignal,
): Promise<StudioImageResult> {
  const started = Date.now();
  const prompt = String(params?.prompt ?? "").trim();
  if (prompt === "") return { ok: false, error: "提示词是空的" };

  // 本机模型走本地端点：不要 key，也不该因为没配 OpenRouter 就报错。
  const localId = localImageModelId(params.model);
  if (localId !== null) {
    // 本机模型一次要算几十秒到二十分钟，`fetch` 那套 5 分钟响应头超时会把还在算的
    // 请求掐掉；调用方没注入假实现（单测）时，本地这条一律走自己的客户端。
    const http = fetchImpl === fetch ? mlxFetch : (fetchImpl as unknown as MlxHttp);
    return localImage(workspace, params, prompt, localId, env, http, signal, started);
  }

  const model = resolveModel(params.model, env);
  if (model.slug === undefined) return { ok: false, error: model.error ?? "没有指定图片模型" };

  const key = apiKey(env);
  if (key === null) {
    return {
      ok: false,
      error: "没有 OpenRouter key，生图发不出去：设置 → 模型 里填一个，或设 OPENROUTER_API_KEY",
      elapsedMs: Date.now() - started,
    };
  }

  // 参考图张数先过能力表：多给的那几张云端也吃不下，早点说。
  const askedRefs = (params.refs ?? []).filter((rel) => String(rel ?? "").trim() !== "");
  const cloudRefCap = studioModelCaps(params.model)?.refs ?? null;
  if (cloudRefCap !== null && askedRefs.length > cloudRefCap.max) {
    return {
      ok: false,
      error: `这个模型最多 ${cloudRefCap.max} 张参考图，现在给了 ${askedRefs.length} 张`,
      elapsedMs: Date.now() - started,
    };
  }
  const refs = await readRefImages(workspace, params.refs);
  if ("error" in refs) return { ok: false, error: refs.error, elapsedMs: Date.now() - started };

  const caps = MODEL_CAPS[model.slug];
  const tier = resolutionTier(params.resolution, caps);
  const aspect = aspectParam(params.aspectRatio, caps);
  const quality = qualityParam(params.resolution, caps);
  const payload = {
    model: model.slug,
    prompt,
    n: 1,
    // 要内联 base64：URL 会过期，多一次下载就多一个失败点。
    response_format: "b64_json",
    ...(aspect === undefined ? {} : { aspect_ratio: aspect }),
    ...(tier === undefined ? {} : { resolution: tier }),
    ...(quality === undefined ? {} : { quality }),
    ...(refs.urls.length === 0
      ? {}
      : { input_references: refs.urls.map((url) => ({ type: "image_url", image_url: { url } })) }),
  };

  const gate = withDeadline(signal, TIMEOUT_MS);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${key}`,
  };
  if (baseUrl(env).endsWith("openrouter.ai")) {
    headers["x-title"] = "laji-agent";
  }

  try {
    const res = await fetchImpl(`${baseUrl(env)}/api/v1/images`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: gate.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, error: `OpenRouter 生图 HTTP ${res.status}：${text}`, elapsedMs: Date.now() - started };
    }
    const body = (await res.json().catch(() => ({}))) as ImageResponse;
    if (body.error !== undefined && body.error !== null && errorText(body.error) !== "") {
      return { ok: false, error: errorText(body.error), elapsedMs: Date.now() - started };
    }
    const item = firstImage(body);
    if (item === null) return { ok: false, error: "provider 没回图：响应里既没有 data 也没有 images", elapsedMs: Date.now() - started };

    let bytes: Buffer;
    if (typeof item.b64_json === "string" && item.b64_json !== "") {
      bytes = Buffer.from(item.b64_json, "base64");
      if (bytes.length === 0) return { ok: false, error: "provider 回的 base64 解不出图", elapsedMs: Date.now() - started };
    } else if (typeof item.url === "string" && item.url !== "") {
      const dl = await fetchImpl(item.url, { signal: gate.signal });
      if (!dl.ok) {
        return { ok: false, error: `下载图片失败 HTTP ${dl.status}`, elapsedMs: Date.now() - started };
      }
      bytes = Buffer.from(await dl.arrayBuffer());
    } else {
      return { ok: false, error: "provider 回的图既没有 b64_json 也没有 url", elapsedMs: Date.now() - started };
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      return { ok: false, error: `图片太大（${bytes.length} 字节），超过上限`, elapsedMs: Date.now() - started };
    }

    const mime = (item.media_type ?? "").trim().toLowerCase();
    const ext = EXT_BY_MIME[mime] ?? "png";
    const target = resolveTarget(workspace, params.filename, ext);
    if ("error" in target) return { ok: false, error: target.error, elapsedMs: Date.now() - started };

    await mkdir(path.dirname(target.abs), { recursive: true });
    await writeFile(target.abs, bytes);
    return { ok: true, relPath: target.rel, bytes: bytes.length, elapsedMs: Date.now() - started };
  } catch (e) {
    // 中止有三种来源，界面处理完全不同：用户点的停止不是错误，超时和网络错要报出来。
    if (signal?.aborted === true) return { ok: false, canceled: true, elapsedMs: Date.now() - started };
    if (gate.timedOut()) {
      return { ok: false, error: `图片生成超时（${Math.round(TIMEOUT_MS / 60_000)} 分钟）`, elapsedMs: Date.now() - started };
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e), elapsedMs: Date.now() - started };
  } finally {
    gate.done();
  }
}
