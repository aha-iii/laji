// 创造模式接本地 MLX Serve 的那一条路。
//
// 与 OpenRouter 的异步 job 不同，mlx-serve 是同步的：一次 POST 等到底，回来的不是 mp4，
// 而是原始 RGB 帧（`data`，可能还带一条 pcm 音轨），得自己用 ffmpeg 封装。所以这里干三件事：
// 工作台参数换算成 width/height/num_frames、把 raw 帧编码成 mp4、把失败原因说成人话。
//
// 端点默认 `http://127.0.0.1:11234`（同机的 Studio 页面不需要 key；别的机器要，见 `LAJI_MLX_API_KEY`）。

import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  availableGb,
  estimateVideoGb,
  fitCanvas,
  noteAvailableGb,
  readAvailableGb,
} from "./studio-budget";
import { resolveFfmpeg, runFfmpeg } from "./studio-ffmpeg";
import { mlxFetch, mlxRefusal, type MlxHttp, type MlxResponse } from "./mlx-http";

/** 模型名里带这个串就是本地 MLX 模型：`LTX-2.5-MLX-Serve-4bit`。 */
const MLX_MODEL_MARK = /-mlx-serve-/i;

/** 工作台上的短名 → `/v1/models` 里的真 id。 */
const MLX_ALIASES: Record<string, string> = {
  "本地 · ltx（mlx）": "LTX-2.5-MLX-Serve-4bit",
  "本地 · minimax（mlx）": "MiniMax-H3-FL2VA-MLX-Serve-4bit",
  "ltx": "LTX-2.5-MLX-Serve-4bit",
  "minimax": "MiniMax-H3-FL2VA-MLX-Serve-4bit",
};

const DEFAULT_MLX_BASE = "http://127.0.0.1:11234";

/** 一次同步请求的上限：视频是「渲染完才回」，10 分钟不够。 */
const MLX_TIMEOUT_MS = 30 * 60_000;

/** LTX 的帧数按 8n+1 出，视频 24 fps。 */
const FPS = 24;

/**
 * 显存不够的 400：引擎会用「needs ~51.6 GB but 45.1 GB is available」这种口吻拒掉，
 * 并在括弧里给出「换 turbo」这条路。
 */
const MEMORY_REFUSAL = /GB is available|free GPU memory|attention cache|needs ~/i;

/**
 * 引擎只认自己那套帧数梯子，差一帧就 400：
 * H3 是 5+17k（最多 362 帧 = 15.08s），LTX 是 9+8k（最多 193 帧 = 8.04s）。
 * 按模型算，别再让它自己去猜（之前 10s 会被它偷偷振成 243 帧）。
 */
const FRAME_LADDER = {
  h3: { min: 5, step: 17, max: 362 },
  ltx: { min: 9, step: 8, max: 193 },
} as const;

export function ladderOf(modelId: string): { min: number; step: number; max: number } {
  return /h3/i.test(modelId) ? FRAME_LADDER.h3 : FRAME_LADDER.ltx;
}

/** 把我们要的帧数吸附到梯子上；超上限时原值返回，由调用方直接拒。 */
export function snapFrames(frames: number, ladder: { min: number; step: number; max: number }): number {
  if (frames > ladder.max) return frames;
  const k = Math.round((frames - ladder.min) / ladder.step);
  const snapped = ladder.min + Math.max(0, k) * ladder.step;
  return Math.min(ladder.max, Math.max(ladder.min, snapped));
}

/**
 * 两枪：先正常档，显存不够再退 turbo。
 *
 * 10s / 21:9 / 480P 就是 1120×480 × 243 帧，正常档的 attention cache 要 ~35GB，
 * 加上 16.6GB 的 DiT 超过这台机器的可用显存；turbo 不留 attention cache（4 步采样），
 * 构图和时长都不变，只是细节软一点——比整条出不来强。
 * 第三枪直接降画布：显存不够时降像素比降步数管用得多。
 */
const RECIPE_LADDER: { extra: Record<string, unknown>; size?: string; note?: string }[] = [
  { extra: {} },
  // steps 跟 turbo LoRA 的口径对齐（引擎文档里就是 turbo = 4 步）。实浏：
  // 1120×480 × 243 帧（10s）4 步一共 13.5 分钟；再往上加步数就是线性变慢。
  { extra: { turbo: true, steps: 4 }, note: "显存不够，已用 turbo 档出片（时长与构图不变，细节略软）" },
  // 实测：720p 21:9 × 124 帧要 35.8GB 而只有 25.5GB 可用；同样帧数降到 480P 只占约 1/3。
  // 画幅、时长、构图都不动，只有像素变少。
  {
    extra: { turbo: true, steps: 4 },
    size: "480p",
    note: "显存不够，已自动降到 480P + turbo 出片（画幅、时长不变，清晰度按样片算）",
  },
];

/** 降档顺序：只往小里走，不往大里猜。 */
export const RES_ORDER = ["1080p", "720p", "480p"] as const;

/**
 * 按预算先选一个装得下的画布。
 *
 * 候选按「先保分辨率、再保时长」排：原分辨率原时长 → 原分辨率减到 3 秒
 * → 降一档分辨率 → 直到 480P × 3 秒。预算口径按 turbo 算：turbo 不挂
 * attention cache，是唯一确定能跑的那档。
 */
function planFor(input: {
  resolution: string | undefined;
  aspectRatio: string | undefined;
  frames: number;
  ladder: { min: number; step: number; max: number };
}): ReturnType<typeof fitCanvas> {
  const asked = (input.resolution ?? "720p").trim().toLowerCase();
  const at = RES_ORDER.indexOf(asked as (typeof RES_ORDER)[number]);
  const resList = RES_ORDER.slice(at >= 0 ? at : 1);
  const short = Math.min(input.frames, snapFrames(3 * FPS, input.ladder));
  const frameList = input.frames > short ? [input.frames, short] : [input.frames];
  const candidates = resList.flatMap((r) => {
    const [w, h] = mlxSizeFor(r, input.aspectRatio);
    return frameList.map((f) => ({ resolution: r, width: w, height: h, frames: f }));
  });
  return fitCanvas(candidates);
}

/**
 * 分辨率 × 画幅 → 像素尺寸。宽高都得是 32 的倍数（模型硬要求），
 * 所以 720p 落在 736 而不是 720。
 */
const DIMENSIONS: Record<string, Record<string, [number, number]>> = {
  "480p": {
    "16:9": [832, 480],
    "9:16": [480, 832],
    "1:1": [640, 640],
    "4:3": [640, 480],
    "3:4": [480, 640],
    "21:9": [1120, 480],
  },
  "720p": {
    "16:9": [1280, 736],
    "9:16": [736, 1280],
    "1:1": [768, 768],
    "4:3": [960, 736],
    "3:4": [736, 960],
    "21:9": [1728, 736],
  },
  "1080p": {
    "16:9": [1920, 1088],
    "9:16": [1088, 1920],
    "1:1": [1024, 1024],
    "4:3": [1440, 1088],
    "3:4": [1088, 1440],
    "21:9": [2560, 1088],
  },
  // 只有出图会用到 4K。出片不接受 4K，本地模型也背不上那么大的帧缓冲。
  "4k": {
    "16:9": [3840, 2176],
    "9:16": [2176, 3840],
    "1:1": [2048, 2048],
    "4:3": [2880, 2176],
    "3:4": [2176, 2880],
    "21:9": [5120, 2176],
  },
};

export interface MlxVideoParams {
  prompt: string;
  /** 模型 id 或工作台短名。 */
  model: string;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  /** 参考素材的 data URL（主进程已经读好了）。 */
  refs?: string[];
  refMode?: string;
  /** 尾帧图（关键帧驱动的最后一段才传）：让这一段收在指定画面上。 */
  lastFrame?: string;
  /** 调用方的取消闸门（界面上的「停止」）。abort 后请求立刻断，不会继续烧 GPU。 */
  signal?: AbortSignal;
}

export interface MlxEncodeJob {
  rgb: Buffer;
  pcm?: Buffer;
  width: number;
  height: number;
  fps: number;
  audioSampleRate?: number;
  audioChannels?: number;
  /** 目标 mp4 的绝对路径。 */
  out: string;
}

/** 编码器可注入：单测不依赖机器上装没装 ffmpeg。 */
export type MlxEncoder = (job: MlxEncodeJob) => Promise<{ error?: string }>;

export interface MlxVideoResult {
  ok: boolean;
  /** 用户自己停的：不是失败，界面不该弹错误。 */
  canceled?: boolean;
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  /** 成片真实秒数：显存规划可能把时长砍短，界面照实际显示。 */
  actualSecs?: number;
  /** 降级说明（比如显存不够退到了 turbo 档），界面照实显示。 */
  note?: string;
  error?: string;
}

interface MlxVideoBody {
  frames?: number;
  width?: number;
  height?: number;
  fps?: number;
  format?: string;
  data?: string;
  audio_sample_rate?: number;
  audio_channels?: number;
  audio_data?: string;
  error?: unknown;
}

/**
 * 值不值得走本地通道：模型名认得出来（或者调用方用 `LAJI_VIDEO_PROVIDER=mlx`
 * 把整台工作台切到本地），就不该再拿 OpenRouter 的 key 去挡它。
 */
export function isMlxModel(requested: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if ((env.LAJI_VIDEO_PROVIDER ?? "").trim().toLowerCase() === "mlx") return true;
  const name = (requested ?? "").trim() || (env.LAJI_VIDEO_MODEL ?? "").trim();
  if (name === "") return false;
  return MLX_MODEL_MARK.test(name) || MLX_ALIASES[name.toLowerCase()] !== undefined;
}

/** 工作台短名 → 真模型 id；已经是 id 就原样返回。 */
export function mlxModelId(requested: string | undefined, env: NodeJS.ProcessEnv): string {
  const name = (requested ?? "").trim();
  const fallback = (env.LAJI_VIDEO_MODEL ?? "").trim();
  const wanted = name === "" ? fallback : name;
  return MLX_ALIASES[wanted.toLowerCase()] ?? wanted;
}

/** 同一个 base：可以写到 `/v1`，也可以只写主机。 */
function mlxPath(env: NodeJS.ProcessEnv, suffix: string): string {
  const raw = (env.LAJI_MLX_BASE_URL ?? env.MLX_SERVE_BASE_URL ?? "").trim();
  const base = (raw === "" ? DEFAULT_MLX_BASE : raw).replace(/\/+$/, "");
  return (base.endsWith("/v1") ? base : `${base}/v1`) + suffix;
}

/** `/v1/video/generations`。 */
export function mlxEndpoint(env: NodeJS.ProcessEnv): string {
  return mlxPath(env, "/video/generations");
}

/** `/v1/images/generations`：纯文生图。 */
export function mlxImageEndpoint(env: NodeJS.ProcessEnv): string {
  return mlxPath(env, "/images/generations");
}

/** `/v1/images/edits`：带参考图的出图，multipart 上传（本机引擎只认这个入口吃图）。 */
export function mlxImageEditsEndpoint(env: NodeJS.ProcessEnv): string {
  return mlxPath(env, "/images/edits");
}

/** 本地服务的鉴权头：同一台机器不需要 key，跨机才看 `LAJI_MLX_API_KEY`。 */
export function mlxAuthHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const key = (env.LAJI_MLX_API_KEY ?? env.MLX_SERVE_API_KEY ?? "").trim();
  return key === "" ? {} : { Authorization: `Bearer ${key}` };
}

/** JSON 请求头 = 鉴权 + content-type。multipart 不能带这个 content-type（得让 fetch 自己写 boundary）。 */
export function mlxHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  return { "Content-Type": "application/json", ...mlxAuthHeaders(env) };
}

const FALLBACK_SIZE: [number, number] = [1280, 736];

/** 721→恰好尺寸：出片和出图共用一个口径。*/
export function mlxSizeFor(
  resolution: string | undefined,
  aspectRatio: string | undefined,
  fallback: [number, number] = FALLBACK_SIZE,
): [number, number] {
  const asked = (resolution ?? "720p").trim();
  const byRes = DIMENSIONS[asked] ?? DIMENSIONS[asked.toLowerCase()] ?? DIMENSIONS["720p"];
  if (byRes === undefined) return fallback;
  return byRes[(aspectRatio ?? "16:9").trim()] ?? byRes["16:9"] ?? fallback;
}

/** 秒 → LTX 的帧数（8n+1）。没给时长就按 5s 走，和界面默认一致。 */
export function framesFor(duration: number | undefined): number {
  const secs = typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? duration : 5;
  const frames = Math.round((secs * FPS) / 8) * 8 + 1;
  return Math.max(9, frames);
}

/** `base64,xxx` → `xxx`：模型只收裸 base64。 */
function stripDataUrl(url: string): string {
  const comma = url.indexOf(",");
  return comma >= 0 ? url.slice(comma + 1) : url;
}

/**
 * 把「超时」和「用户点了停止」合成一个 signal。
 *
 * 外部 signal 只是转发进来，分辨是谁触发的看 `外部.aborted` 就知道。
 * `done()` 必须调用，否则 timer 会拖住进程。
 */
function abortWith(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("timeout")), ms);
  const relay = () => ctrl.abort(signal?.reason);
  if (signal !== undefined) {
    if (signal.aborted) relay();
    else signal.addEventListener("abort", relay, { once: true });
  }
  return {
    signal: ctrl.signal,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", relay);
    },
  };
}

export { resolveFfmpeg };

/** 默认编码器：raw RGB（+ 可选 pcm）→ H.264 mp4。临时文件放系统临时目录，完事就删。 */
export const encodeWithFfmpeg: MlxEncoder = async (job) => {
  const bin = resolveFfmpeg(process.env);
  if (bin === null) {
    return { error: "找不到 ffmpeg：装一个（brew install ffmpeg）或放到 ~/.mlx-serve/bin/ffmpeg，否则本地出片只能停在 raw 帧" };
  }
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const rgbPath = path.join(tmpdir(), `laji-mlx-${stamp}.rgb`);
  const pcmPath = path.join(tmpdir(), `laji-mlx-${stamp}.pcm`);
  try {
    await writeFile(rgbPath, job.rgb);
    const args = [
      "-v", "error", "-y",
      "-f", "rawvideo", "-pix_fmt", "rgb24",
      "-s", `${job.width}x${job.height}`, "-r", String(job.fps),
      "-i", rgbPath,
    ];
    if (job.pcm !== undefined && job.pcm.byteLength > 0) {
      await writeFile(pcmPath, job.pcm);
      args.push(
        "-f", "s16le",
        "-ar", String(job.audioSampleRate ?? 48_000),
        "-ac", String(job.audioChannels ?? 2),
        "-i", pcmPath,
      );
    }
    args.push("-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p");
    if (job.pcm !== undefined && job.pcm.byteLength > 0) args.push("-c:a", "aac", "-b:a", "192k");
    args.push(job.out);

    await mkdir(path.dirname(job.out), { recursive: true });
    const err = await runFfmpeg(bin, args);
    return err === null ? {} : { error: `ffmpeg 编码失败（${bin}）：${err.slice(0, 400)}` };
  } finally {
    await rm(rgbPath, { force: true }).catch(() => {});
    await rm(pcmPath, { force: true }).catch(() => {});
  }
};

/**
 * 跑一次单段本地视频生成（不拆段）。成功时产物已经落在 `target.abs`。
 *
 * 失败一律回 `{ ok: false, error }`，把服务端原文带上——本地模型的 400 往往
 * 名字段（"width must be a multiple of 32"），藏起来就没法修。
 */
export async function generateMlxVideo(
  params: MlxVideoParams,
  target: { rel: string; abs: string },
  env: NodeJS.ProcessEnv,
  http: MlxHttp = mlxFetch,
  encode: MlxEncoder = encodeWithFfmpeg,
  fixedFrames?: number,
): Promise<MlxVideoResult> {
  const started = Date.now();
  const modelId = mlxModelId(params.model, env);
  const ladder = ladderOf(modelId);
  const wanted = fixedFrames ?? framesFor(params.duration);
  // 超上限就当场拒：这台机上一轮要十几到二十分钟，让它白跑才是真浪费。
  if (wanted > ladder.max) {
    const maxSecs = (ladder.max / FPS).toFixed(1);
    return {
      ok: false,
      error: `本地这个模型单条最多 ${maxSecs} 秒（${ladder.max} 帧）：把时长调小，或拆成两条各自出片再拼`,
      elapsedMs: Date.now() - started,
    };
  }

  // 显存预算：发出去之前就算好要多少。以前每镜都要白撞一次 400 才知道装不下。
  const plan = planFor({
    resolution: params.resolution,
    aspectRatio: params.aspectRatio,
    frames: snapFrames(wanted, ladder),
    ladder,
  });
  if (plan === null) {
    const most = mlxSizeFor("480p", params.aspectRatio);
    return {
      ok: false,
      error: `本机可用显存约 ${availableGb()} GB，连最小的 480P×3 秒（${most[0]}×${most[1]}）都装不下：先关掉别的占显存的程序，或把镜头的时长改成 3 秒`,
      elapsedMs: Date.now() - started,
    };
  }

  const [width, height] = [plan.width, plan.height];
  const normalGb = estimateVideoGb({ width, height, frames: plan.frames, cached: true }).gb;
  // 正常档（带 attention cache）装不下就直接从 turbo 开始，省一轮白撞。
  const steps = normalGb <= availableGb() ? RECIPE_LADDER : RECIPE_LADDER.slice(1);
  const dropped =
    plan.resolution === (params.resolution ?? "720p").trim().toLowerCase() &&
    plan.frames === snapFrames(wanted, ladder)
      ? undefined
      : `本机可用显存约 ${availableGb()} GB，这单按 ${plan.resolution.toUpperCase()} · ${(plan.frames / FPS).toFixed(1)} 秒出`;

  const body: Record<string, unknown> = {
    model: modelId,
    prompt: params.prompt,
    width,
    height,
    num_frames: plan.frames,
  };

  // 本地模型只有关键帧能力：首帧/尾帧各一张，其他参考模式把第一张当首帧。
  const refs = (params.refs ?? []).filter((r) => typeof r === "string" && r !== "");
  const first = refs[0];
  if (first !== undefined) {
    const mode = (params.refMode ?? "").trim();
    body[mode === "尾帧" ? "last_frame_image" : "first_frame_image"] = stripDataUrl(first);
  }
  // 关键帧的尾帧：只有当这一段就是整镜最后一段时才有意义。
  if (params.lastFrame !== undefined && params.lastFrame !== "") {
    body.last_frame_image = stripDataUrl(params.lastFrame);
  }

  const headers = mlxHeaders(env);

  const guard = abortWith(params.signal, MLX_TIMEOUT_MS);
  let res: MlxResponse | Error = new Error("请求没有发出去");
  let raw: MlxVideoBody | null = null;
  let refusal = "";
  let note: string | undefined = dropped;
  try {
    // 显存不够是个 400，而且发生在开跑之前，所以重打一次几乎不花时间。
    for (const step of steps) {
      if (guard.signal.aborted) break;
      // 降档只往下走：当前画布已经不大于这一档就别白打一轮。
      const dims = step.size === undefined ? undefined : mlxSizeFor(step.size, params.aspectRatio);
      if (dims !== undefined && dims[0] * dims[1] >= width * height) continue;
      const shape = dims === undefined ? {} : { width: dims[0], height: dims[1] };
      const r = await http(mlxEndpoint(env), {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, ...shape, ...step.extra }),
        signal: guard.signal,
      }).catch((e: unknown) => e as Error);
      res = r;
      if (r instanceof Error) break;
      if (r.ok) {
        raw = (await r.json().catch(() => null)) as MlxVideoBody | null;
        // 引擎真的降了档就用它的说法；没降就保留预算那句（否则用户不知道画质为何变了）。
        note = step.note ?? note;
        break;
      }
      const text = await r.text().catch(() => "");
      refusal = mlxRefusal(r.status, text);
      // 服务端说的是真话：把实报的可用显存记下来，下一镜的预算就更准。
      noteAvailableGb(readAvailableGb(text));
      // 不是显存问题就别瞎降级：字段错、模型不认，退一次还是一样错。
      if (!MEMORY_REFUSAL.test(text)) break;
    }
  } finally {
    guard.done();
  }

  const elapsed = Date.now() - started;
  if (params.signal?.aborted === true) {
    return { ok: false, canceled: true, error: "已取消", elapsedMs: elapsed };
  }
  if (res instanceof Error) {
    const why = elapsed >= MLX_TIMEOUT_MS ? `超过 ${MLX_TIMEOUT_MS / 60_000} 分钟没回` : res.message;
    return { ok: false, error: `连不上本地模型服务：${why}（地址 ${mlxEndpoint(env)}）`, elapsedMs: elapsed };
  }
  if (!res.ok) {
    return { ok: false, error: refusal === "" ? `本地模型拒绝（HTTP ${res.status}）` : refusal, elapsedMs: elapsed };
  }
  if (raw === null) {
    return { ok: false, error: "本地模型回的不是 JSON", elapsedMs: elapsed };
  }
  if (raw.error !== undefined && raw.error !== null) {
    const detail = typeof raw.error === "string" ? raw.error : JSON.stringify(raw.error);
    return { ok: false, error: `本地模型报错：${detail.slice(0, 400)}`, elapsedMs: Date.now() - started };
  }

  const frames = typeof raw.frames === "number" ? raw.frames : 0;
  const w = typeof raw.width === "number" ? raw.width : 0;
  const h = typeof raw.height === "number" ? raw.height : 0;
  if (typeof raw.data !== "string" || raw.data === "" || frames <= 0 || w <= 0 || h <= 0) {
    return { ok: false, error: "本地模型没返回视频帧（frames/width/height/data 缺项）", elapsedMs: Date.now() - started };
  }

  const rgb = Buffer.from(raw.data, "base64");
  const expected = frames * w * h * 3;
  if (rgb.byteLength !== expected) {
    return {
      ok: false,
      error: `帧数据长度不对：拿到 ${rgb.byteLength} 字节，按 ${frames}帧 ${w}x${h} 应该是 ${expected}（format=${raw.format ?? "?"}）`,
      elapsedMs: Date.now() - started,
    };
  }

  const pcm = typeof raw.audio_data === "string" && raw.audio_data !== "" ? Buffer.from(raw.audio_data, "base64") : undefined;
  const fps = typeof raw.fps === "number" && raw.fps > 0 ? raw.fps : FPS;
  const encoded = await encode({
    rgb,
    pcm,
    width: w,
    height: h,
    fps,
    audioSampleRate: raw.audio_sample_rate,
    audioChannels: raw.audio_channels,
    out: target.abs,
  });
  if (encoded.error !== undefined) {
    return { ok: false, error: encoded.error, elapsedMs: Date.now() - started };
  }

  const bytes = await stat(target.abs).then((s) => s.size).catch(() => rgb.byteLength);
  return {
    ok: true,
    relPath: target.rel,
    bytes,
    actualSecs: frames / fps,
    elapsedMs: Date.now() - started,
    ...(note !== undefined ? { note } : {}),
  };
}
