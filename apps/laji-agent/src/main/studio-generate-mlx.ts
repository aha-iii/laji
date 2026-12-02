// 创造模式接本地 MLX Serve 的那一条路。
//
// 与 OpenRouter 的异步 job 不同，mlx-serve 是同步的：一次 POST 等到底，回来的不是 mp4，
// 而是原始 RGB 帧（`data`，可能还带一条 pcm 音轨），得自己用 ffmpeg 封装。所以这里干三件事：
// 工作台参数换算成 width/height/num_frames、把 raw 帧编码成 mp4、把失败原因说成人话。
//
// 端点默认 `http://127.0.0.1:11234`（同机的 Studio 页面不需要 key；别的机器要，见 `LAJI_MLX_API_KEY`）。

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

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

/** `/v1/video/generations` 的地址：base 可以写到 `/v1`，也可以只写主机。 */
export function mlxEndpoint(env: NodeJS.ProcessEnv): string {
  const raw = (env.LAJI_MLX_BASE_URL ?? env.MLX_SERVE_BASE_URL ?? "").trim();
  const base = (raw === "" ? DEFAULT_MLX_BASE : raw).replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/video/generations` : `${base}/v1/video/generations`;
}

const FALLBACK_SIZE: [number, number] = [1280, 736];

function sizeFor(resolution: string | undefined, aspectRatio: string | undefined): [number, number] {
  const byRes = DIMENSIONS[(resolution ?? "720p").trim()] ?? DIMENSIONS["720p"];
  if (byRes === undefined) return FALLBACK_SIZE;
  return byRes[(aspectRatio ?? "16:9").trim()] ?? byRes["16:9"] ?? FALLBACK_SIZE;
}

/** 秒 → LTX 的帧数（8n+1）。没给时长就按 5s 走，和界面默认一致。 */
function framesFor(duration: number | undefined): number {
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

/** 找 ffmpeg：显式配置 → 本机 MLX-Serve 自带的那一份 → PATH。 */
export function resolveFfmpeg(env: NodeJS.ProcessEnv): string | null {
  const explicit = (env.LAJI_FFMPEG ?? env.FFMPEG ?? "").trim();
  if (explicit !== "") return explicit;
  const bundled = path.join(homedir(), ".mlx-serve", "bin", "ffmpeg");
  if (existsSync(bundled)) return bundled;
  return "ffmpeg";
}

function runFfmpeg(bin: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      // 自带的 ffmpeg 把依赖库放在自己旁边，得指一下。
      env: bin.includes("/") ? { ...process.env, DYLD_LIBRARY_PATH: path.dirname(bin), LD_LIBRARY_PATH: path.dirname(bin) } : process.env,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.on("error", (e) => resolve(e.message));
    child.on("close", (code) => resolve(code === 0 ? null : stderr.trim() || `ffmpeg 退出码 ${code}`));
  });
}

/** 默认编码器：raw RGB（+ 可选 pcm）→ H.264 mp4。临时文件放系统临时目录，完事就删。 */
export const encodeWithFfmpeg: MlxEncoder = async (job) => {
  const bin = resolveFfmpeg(process.env);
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
 * 跑一次本地视频生成。同步请求，成功时产物已经落在 `targetAbs`。
 *
 * 失败一律回 `{ ok: false, error }`，把服务端原文带上——本地模型的 400 往往
 * 名字段（"width must be a multiple of 32"），藏起来就没法修。
 */
export async function generateMlxVideo(
  params: MlxVideoParams,
  target: { rel: string; abs: string },
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  encode: MlxEncoder = encodeWithFfmpeg,
): Promise<MlxVideoResult> {
  const started = Date.now();
  const [width, height] = sizeFor(params.resolution, params.aspectRatio);
  const body: Record<string, unknown> = {
    model: mlxModelId(params.model, env),
    prompt: params.prompt,
    width,
    height,
    num_frames: framesFor(params.duration),
  };

  // 本地模型只有关键帧能力：首帧/尾帧各一张，其他参考模式把第一张当首帧。
  const refs = (params.refs ?? []).filter((r) => typeof r === "string" && r !== "");
  const first = refs[0];
  if (first !== undefined) {
    const mode = (params.refMode ?? "").trim();
    body[mode === "尾帧" ? "last_frame_image" : "first_frame_image"] = stripDataUrl(first);
  }

  const key = (env.LAJI_MLX_API_KEY ?? env.MLX_SERVE_API_KEY ?? "").trim();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key !== "") headers.Authorization = `Bearer ${key}`;

  const guard = abortWith(params.signal, MLX_TIMEOUT_MS);
  let res: Response | Error = new Error("请求没有发出去");
  let raw: MlxVideoBody | null = null;
  try {
    res = await fetchImpl(mlxEndpoint(env), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: guard.signal,
    }).catch((e: unknown) => e as Error);
    if (!(res instanceof Error)) {
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return { ok: false, error: `本地模型拒了这次请求（HTTP ${res.status}）：${text.slice(0, 500)}`, elapsedMs: Date.now() - started };
      }
      raw = (await res.json().catch(() => null)) as MlxVideoBody | null;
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
  const encoded = await encode({
    rgb,
    pcm,
    width: w,
    height: h,
    fps: typeof raw.fps === "number" && raw.fps > 0 ? raw.fps : FPS,
    audioSampleRate: raw.audio_sample_rate,
    audioChannels: raw.audio_channels,
    out: target.abs,
  });
  if (encoded.error !== undefined) {
    return { ok: false, error: encoded.error, elapsedMs: Date.now() - started };
  }

  const bytes = await stat(target.abs).then((s) => s.size).catch(() => rgb.byteLength);
  return { ok: true, relPath: target.rel, bytes, elapsedMs: Date.now() - started };
}
