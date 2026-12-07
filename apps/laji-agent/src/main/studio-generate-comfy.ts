/**
 * ComfyUI 那条本地出片通道。
 *
 * 和 MLX 那条的区别：MLX 是「一张关键帧 + 一段提示词」的同步接口，ComfyUI 是
 * 「把节点图提交给队列、再等产物」。所以这里不做「模型怎么画」的决定，只负责四件事：
 * 把图传上去、把节点图拼对、守在队列上等、把 mp4 取回来。
 *
 * 节点图不是从用户的工作流文件读的：那批 T8 工作流依赖 `int8_convrot` 权重与 VDN
 * 适配目录，这台机器上没有。这里用 `ref2va_pruned_bf16` 直接拼最小链路，
 * 参数取本机实测跑通过的那组（448x256 / 24fps / native 音轨）。
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** 模型名里认 ComfyUI 的标记；`LAJI_VIDEO_PROVIDER=comfy` 可以把整条工作台切过来。 */
export const COMFY_MODEL_MARK = /comfyui/i;

export const COMFY_MODEL_ID = "本地 · ComfyUI（H3 参考）";

/** 本机 ComfyUI 默认端口。 */
const DEFAULT_COMFY_BASE = "http://127.0.0.1:8188";

/** 单镜最多带几张人物参考：再多会互相抢主体，是实测出来的上限而不是接口限制。 */
export const MAX_COMFY_REFS = 6;

/** 声线样本上限：节点的 `ref_audios` 只开了 3 个槽。 */
export const MAX_COMFY_VOICES = 3;

/** 出片帧率：H3 的参考视频按 24fps 出，和 `official_2_to_15s` 的建议一致。 */
/** 没指定帧率时的基准：H3 自己按 24fps 出，UI 不传就照这个。 */
const COMFY_FPS = 24;

/** 提交后最长等多久：14B 权重冷启动 + 15s 片段留足余量。 */
/**
 * 一条片子最多等多久。
 * 六个角色脸 + 三条声线的重活实测就要几分钟，ComfyUI 前面再排着别家的任务时
 * 二十分钟根本不够——一脚踩空就把已经排上的活报成失败，用户还得手动重试。留一小时。
 */
/**
 * 排队 + 执行的总兜底。批量出片时一镜后面还排着十几镜，等上几小时是常态；
 * 拿单镜的 60 分钟去卡它，会把「排在别人后面」误判成「出片失败」。
 */
const COMFY_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** 真正开跑之后的单镜上限：超了才是真卡住。 */
const COMFY_RUN_TIMEOUT_MS = 45 * 60 * 1000;
const POLL_MS = 3000;

/**
 * 出片后的补帧 + 超分。
 *
 * 直接按目标档生成本身是拿几十分钟的采样去换像素，不划算：同一个模型在低分辨率
 * 区间画得又快又准，缺的只是分辨率与帧率。所以生成阶段一律按 POST_GEN_RES 跑，
 * 出来后再用 RIFE 补帧、RealESRGAN 超分、lanczos 对齐到用户在页面上选的那一档。
 * 实测 5 秒片的后处理只要 3 分钟量级。
 */
const POST_TIMEOUT_MS = 20 * 60 * 1000;
const POST_RIFE_MODEL = "rife49.pth";
const POST_UPSCALE_MODEL = "RealESRGAN_x2.pth";
/** 补帧后交付的帧率倍数：24→48、30→60。 */
const POST_FPS_MULTIPLIER = 2;
/** 生成阶段的档位：720P 生成 → 超分到页面选的目标档。
 * 之前按 480P 采样再拉 1080P 是 2.25 倍插值，人脸细节全是猜出来的。 */
const POST_GEN_RES = "720P";
/**
 * 采样步数：同一步数下耗时才线性涨，4 步在本地实测是能看的草稿档，
 * 定稿要更细节时再传 8。
 */
const COMFY_STEPS_DRAFT = 4;
const COMFY_STEPS_FINAL = 8;
/** 后处理的目标档位兼默认值：正常取页面选的清晰度，没传才落到这。 */
const POST_TARGET_RES = "1080P";

export interface ComfyPostOptions {
  /** 补帧倍数；1 = 不补。 */
  fpsMultiplier?: number;
  /** 超分目标档位，默认取调用方传的 resolution（页面选的清晰度）。 */
  targetResolution?: string;
}

export interface ComfyParams {
  prompt: string;
  /** 参考图，data URL（角色造型 + 手挂素材，调用方已排好序）。 */
  refs?: readonly string[];
  /**
   * 首帧，data URL。接上节点的 `first_frame` 口，画面就从这一帧开始——
   * 相邻镜衔接（续拍）靠的就是它；塞进参考图里只是「长得像」。
   */
  firstFrame?: string;
  /** 末帧，data URL：和首帧一起给就是 FL2VA，镜尾也对得上下一镜。 */
  lastFrame?: string;
  /** 角色声线样本，data URL 音频；第 n 条对应提示词里的 `<Audio n>`。 */
  voices?: readonly string[];
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  /** 用户选的帧率。以前写死 24，界面上选 30 根本不生效；现在原样交给节点。 */
  fps?: number;
  /** 采样步数，不传走草稿 4 步。 */
  steps?: number;
  seed?: number;
  /** 出片后补帧 + 超分；不传就按默认（×2 补帧、拉到页面选的档），传 false 关掉。 */
  post?: ComfyPostOptions | false;
  signal?: AbortSignal;
}

export interface ComfyResult {
  ok: boolean;
  canceled?: boolean;
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  actualSecs?: number;
  note?: string;
  error?: string;
}

export interface ComfyTarget {
  rel: string;
  abs: string;
}

/** ComfyUI 的地址：允许只填主机，也允许带尾斜杠。 */
export function comfyBase(env: NodeJS.ProcessEnv): string {
  const raw = (env.LAJI_COMFY_BASE_URL ?? env.COMFYUI_BASE_URL ?? "").trim();
  const base = raw === "" ? DEFAULT_COMFY_BASE : raw;
  return base.replace(/\/+$/, "");
}

/** 值不值得走这条通道：认得出模型名，或者调用方显式把 provider 切成 comfy。 */
export function isComfyModel(requested: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if ((env.LAJI_VIDEO_PROVIDER ?? "").trim().toLowerCase() === "comfy") return true;
  const name = (requested ?? "").trim();
  return name !== "" && COMFY_MODEL_MARK.test(name);
}

/**
 * 提示词里的「参考图1」翻成模型认的 `<Picture 1>`。
 *
 * UI 上人物是「参考图1 是 阿岚」这么写的——模型不认中文编号，只认这个标记；
 * 已经有 `<Picture n>` 的原文不动。
 */
export function comfyPrompt(prompt: string, refCount: number): string {
  let out = prompt.replace(/参考图\s*(\d+)/g, (_m, n: string) => `<Picture ${n}>`);
  out = out.replace(/参考音频\s*(\d+)/g, (_m, n: string) => `<Audio ${n}>`);
  if (refCount > 0 && !/<Picture\s+\d+>/i.test(out)) {
    const names = Array.from({ length: refCount }, (_v, i) => `<Picture ${i + 1}>`).join("、");
    out = `${names} 是这一镜里的人物参考。${out}`;
  }
  return out;
}

/** 画幅 → 节点要的宽高。用户选哪档就给哪档的真实长边，不再偷缩。H3 吃 32 的倍数。 */
export function comfySize(
  resolution: string | undefined,
  aspectRatio: string | undefined,
): { width: number; height: number } {
  const tier = (resolution ?? "").trim().toLowerCase();
  const long = tier === "4k" ? 3840 : tier === "1080p" ? 1920 : tier === "720p" ? 1280 : 854;
  const ratio = (() => {
    switch (aspectRatio) {
      case "9:16":
        return 9 / 16;
      case "1:1":
        return 1;
      case "21:9":
        return 21 / 9;
      case "4:3":
        return 4 / 3;
      case "3:4":
        return 3 / 4;
      default:
        return 16 / 9;
    }
  })();
  const round32 = (n: number) => Math.max(256, Math.round(n / 32) * 32);
  // 横向时 `long` 是宽，纵向时它变成高，这样换比例不会把画面整体缩小。
  if (ratio >= 1) return { width: round32(long), height: round32(long / ratio) };
  return { width: round32(long * ratio), height: round32(long) };
}

/**
 * 时长 → 帧数：吸附到 H3 的 `17k+5` 网格（5/22/39/56/73/90/107/124…）。
 * 124 帧 = 5.2 秒，既在训练区间下界、又是本机稳跑上限；
 * 超 124 会内存换页、latent 损坏出噪点废片，所以钳在这里。
 */
export function comfyFrames(duration: number | undefined, fps?: number): number {
  const secs = typeof duration === "number" && Number.isFinite(duration) ? duration : 5;
  const rate = typeof fps === "number" && Number.isFinite(fps) && fps > 0 ? fps : COMFY_FPS;
  const target = secs * rate;
  return Math.min(124, 17 * Math.ceil((target - 5) / 17) + 5);
}

interface ComfyHistoryEntry {
  status?: { status_str?: string; completed?: boolean; messages?: unknown[][] };
  outputs?: Record<string, Record<string, unknown>>;
}

interface ComfyVideoFile {
  filename?: string;
  subfolder?: string;
  type?: string;
  metadata?: { duration?: number };
}

/** data URL → 上传用的字节与文件名。 */
function decodeDataUrl(url: string, kind: "image" | "audio"): { bytes: Buffer; name: string; mime: string } | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url.trim());
  if (m === null) return null;
  const mime = m[1] ?? "";
  const body = m[2] ?? "";
  if (!mime.startsWith(`${kind}/`) || body === "") return null;
  const bytes = Buffer.from(body, "base64");
  if (bytes.length === 0) return null;
  const ext = EXT_BY_MIME[mime] ?? (kind === "image" ? "png" : "wav");
  return { bytes, name: `laji_${kind}_${Math.random().toString(36).slice(2, 10)}.${ext}`, mime };
}

/** 上传时用的后缀：ComfyUI 按后缀选解码器，猜错就是读不出来。 */
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/ogg": "ogg",
};

/** 把一张参考图塞进 ComfyUI 的 input 目录，回来的是 `LoadImage` 要的文件名。 */
async function uploadRef(
  base: string,
  img: { bytes: Buffer; name: string; mime: string },
  signal?: AbortSignal,
): Promise<string | null> {
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(img.bytes)], { type: img.mime }), img.name);
  form.append("overwrite", "true");
  const res = await fetch(`${base}/upload/image`, {
    method: "POST",
    body: form,
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) return null;
  const body = (await res.json().catch(() => ({}))) as { name?: string };
  return typeof body.name === "string" && body.name !== "" ? body.name : null;
}

/** 拼节点图：本机实测跑通的那条最小 ref2va 链路。 */
function buildGraph(args: {
  prompt: string;
  images: string[];
  voices: string[];
  width: number;
  height: number;
  frames: number;
  fps: number;
  /** 采样步数：少一步就少一轮全片扩散。 */
  steps: number;
  seed: number;
  prefix: string;
  /** 首帧图（LoadImage 的 input 文件名）：走 `first_frame` 口才是真首帧。 */
  firstFrame?: string;
  /** 末帧图：和首帧一起给就是 FL2VA，镜头头尾都钉死。 */
  lastFrame?: string;
}): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
  const { prompt, images, voices, width, height, frames, fps, steps, seed, prefix, firstFrame, lastFrame } = args;
  /**
   * 任务类型由接了哪些媒体口决定，接错节点直接报错：
   * - 首尾帧都给 → FL2VA（头尾都钉住，衔接最硬）；
   * - 只有尾帧 → L2VA；
   * - 只有首帧 → I2VA（图生视频，画面从这张图开始）；
   * - 首帧 + 参考图/声线 → Hybrid，首帧定开头、参考定长相和音色；
   * - 只有参考 → Ref2VA（照着参考重造，少了参考会报
   *   `REF2VA requires at least one reference media input`）；
   * - 什么都没有 → T2VA（纯文生视频+音频，空镜只能走这条）。
   */
  const hasRefs = images.length > 0 || voices.length > 0;
  const taskType =
    firstFrame !== undefined && lastFrame !== undefined
      ? "FL2VA"
      : firstFrame !== undefined
        ? hasRefs
          ? "Hybrid"
          : "I2VA"
        : lastFrame !== undefined
          ? "L2VA"
          : hasRefs
            ? "Ref2VA"
            : "T2VA";
  const graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {
    "1": {
      class_type: "UNETLoader",
      inputs: { unet_name: "minimax_h3_ref2va_pruned_bf16.safetensors", weight_dtype: "default" }
    },
    "2": {
      class_type: "CLIPLoader",
      inputs: { clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax", device: "default" }
    },
    "3": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" } },
    "4": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } },
    "7": {
      class_type: "MiniMaxH3AudioConditioningT8",
      inputs: {
        clip: ["2", 0],
        video_vae: ["3", 0],
        audio_vae: ["4", 0],
        prompt,
        width,
        height,
        length: frames,
        task_type: taskType,
        // 声线走 `ref_audios` 槽当音色参考，模式必须是 `native`（生成目标音频）。
        // `reference_only` 是「拿 drive_audio 那条现成音频当参考去重造」，节点会直接报
        // `Audio mode reference_only requires drive_audio`。
        audio_mode: "native",
        audio_denoise_strength: 1.0,
        add_source_as_reference: false,
        prompt_primary_audio_ordinal: 0,
        strict_prompt_tags: true,
        ref_image_size: "match",
        reference_video_policy: "official_2_to_15s",
        allow_above_reference_area: true
      }
    },
    "8": {
      class_type: "MiniMaxH3DualClockSamplerT8",
      inputs: {
        model: ["1", 0],
        av_latent: ["7", 1],
        steps,
        shift_video: 12.0,
        shift_audio: 3.0,
        sampler_name: "dual_clock_euler",
        scheduler: "native_flow"
      }
    },
    "9": { class_type: "BasicGuider", inputs: { model: ["8", 0], conditioning: ["7", 0] } },
    "10": { class_type: "RandomNoise", inputs: { noise_seed: seed } },
    "11": {
      class_type: "SamplerCustomAdvanced",
      inputs: { noise: ["10", 0], guider: ["9", 0], sampler: ["8", 1], sigmas: ["8", 2], latent_image: ["7", 1] }
    },
    "12": {
      class_type: "MiniMaxH3AVDecodeT8",
      inputs: { av_latent: ["11", 0], video_vae: ["3", 0], audio_vae: ["4", 0] }
    },
    // `audio` 必须接 AVDecode 的 generated_audio：conditioning 的 mux_audio 只在
    // 拿源音频的场景有内容，native 模式下它是空的——接错就是无声 mp4。
    "13": {
      class_type: "CreateVideo",
      inputs: { images: ["12", 0], fps, audio: ["12", 1], codec: "auto" }
    },
    "14": {
      class_type: "SaveVideo",
      inputs: { video: ["13", 0], filename_prefix: prefix, format: "auto", codec: "auto" }
    }
  };
  /* 首尾帧单独走 `first_frame` / `last_frame` 口（optional IMAGE），不是塞进参考图：
     塞参考图只是「长得像」，真首帧才是「从这一帧开始」，末尾同理。 */
  if (firstFrame !== undefined) {
    graph["15"] = { class_type: "LoadImage", inputs: { image: firstFrame } };
    const cond = graph["7"];
    if (cond !== undefined) cond.inputs.first_frame = ["15", 0];
  }
  if (lastFrame !== undefined) {
    graph["16"] = { class_type: "LoadImage", inputs: { image: lastFrame } };
    const cond = graph["7"];
    if (cond !== undefined) cond.inputs.last_frame = ["16", 0];
  }
  // 参考图槽是 autogrow：0 基、键名带组名前缀（`ref_images.ref_image_0`）。
  images.forEach((name, i) => {
    const id = String(20 + i);
    graph[id] = { class_type: "LoadImage", inputs: { image: name } };
    const cond = graph["7"];
    if (cond !== undefined) cond.inputs[`ref_images.ref_image_${i}`] = [id, 0];
  });
  // 声线同构：`ref_audios.ref_audio_0..2`，第 n 条就是提示词里的 `<Audio n>`。
  voices.forEach((name, i) => {
    const id = String(30 + i);
    graph[id] = { class_type: "LoadAudio", inputs: { audio: name } };
    const cond = graph["7"];
    if (cond !== undefined) cond.inputs[`ref_audios.ref_audio_${i}`] = [id, 0];
  });
  return graph;
}

/** 后处理图：读源片 → 补帧 → 超分 → 缩到目标尺寸 → 重新编码（原音轨接回去）。 */
function buildPostGraph(args: {
  file: string;
  width: number;
  height: number;
  fps: number;
  multiplier: number;
  /** 串联几次 RealESRGAN（每次 ×2）；剩下不到一倍的部分交给 lanczos。 */
  upscalePasses: number;
  prefix: string;
}): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
  const { file, width, height, fps, multiplier, upscalePasses, prefix } = args;
  /** 不补帧时把源帧直接接到超分：少一个节点，也少一次全片往返。 */
  const frameSource: [string, number] = multiplier > 1 ? ["3", 0] : ["2", 0];
  const graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {
    "1": { class_type: "LoadVideo", inputs: { file } },
    "2": { class_type: "GetVideoComponents", inputs: { video: ["1", 0] } },
    "4": { class_type: "UpscaleModelLoader", inputs: { model_name: POST_UPSCALE_MODEL } },
  };
  /**
   * 权重只加载一次，串联多个超分节点即可重复使用：864×480 → 1728×960 → 3456×1920。
   * 先靠模型抬倍，最后才用 lanczos 拉那一小截，比一次性硬插值干净很多。
   */
  let upscaled: [string, number] = frameSource;
  for (let i = 0; i < upscalePasses; i += 1) {
    const id = `5${i}`;
    graph[id] = {
      class_type: "ImageUpscaleWithModel",
      inputs: { upscale_model: ["4", 0], image: upscaled },
    };
    upscaled = [id, 0];
  }
  graph["6"] = {
    class_type: "ImageScale",
    inputs: { image: upscaled, upscale_method: "lanczos", width, height, crop: "disabled" },
  };
  graph["7"] = {
    class_type: "CreateVideo",
    inputs: { images: ["6", 0], fps: fps * multiplier, audio: ["2", 1], codec: "auto" },
  };
  graph["8"] = {
    class_type: "SaveVideo",
    inputs: { video: ["7", 0], filename_prefix: prefix, format: "auto", codec: "auto" },
  };
  if (multiplier > 1) {
    graph["3"] = {
      class_type: "RIFE VFI",
      inputs: {
        ckpt_name: POST_RIFE_MODEL,
        frames: ["2", 0],
        clear_cache_after_n_frames: 10,
        multiplier,
        fast_mode: true,
        ensemble: true,
        scale_factor: 1.0,
        dtype: "float32",
        torch_compile: false,
        batch_size: 1,
      },
    };
  }
  return graph;
}

/**
 * 出片后把片拉成目标清晰度与帧率。
 *
 * 失败不当成生成失败：原片已经落盘了，这里只是把它换成更好的那一版。
 */
async function postProcessVideo(args: {
  base: string;
  bytes: Buffer;
  fps: number;
  /** 源片尺寸，用来决定超分串几次。 */
  srcLong: number;
  aspectRatio?: string;
  options?: ComfyPostOptions;
  signal?: AbortSignal;
}): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string }> {
  const { base, bytes, fps, srcLong, aspectRatio, options, signal } = args;
  const raw = options?.fpsMultiplier;
  const multiplier = typeof raw === "number" && Number.isFinite(raw) ? Math.min(4, Math.max(1, Math.trunc(raw))) : POST_FPS_MULTIPLIER;
  const target = (options?.targetResolution ?? POST_TARGET_RES).trim();
  const { width, height } = comfySize(target === "" ? POST_TARGET_RES : target, aspectRatio);
  /**
   * 要抬多少倍就串几次 ×2：480P 目标不串（同一尺寸），720P 一次，1080P 一次
   * （1728 再缩到 1920 比硬插干净），4K 两次（3456 → 3840）。
   */
  const ratio = Math.max(width, height) / Math.max(1, srcLong);
  const upscalePasses = Math.min(2, Math.max(0, Math.round(Math.log2(ratio))));

  const name = await uploadRef(
    base,
    { bytes, name: `laji_pp_${Date.now().toString(36)}.mp4`, mime: "video/mp4" },
    signal,
  );
  if (name === null) return { ok: false, error: "源片传不进 ComfyUI 的 input 目录" };

  const graph = buildPostGraph({
    file: name,
    width,
    height,
    fps,
    multiplier,
    upscalePasses,
    prefix: `laji/pp_${Date.now().toString(36)}`,
  });
  const submit = await fetch(`${base}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: graph, client_id: `laji-pp-${Date.now()}` }),
    ...(signal ? { signal } : {}),
  }).catch((e: unknown) => e as Error);
  if (submit instanceof Error) return { ok: false, error: `后处理提交失败：${submit.message}` };
  const body = (await submit.json().catch(() => ({}))) as { prompt_id?: string; node_errors?: Record<string, unknown> };
  const promptId = body.prompt_id;
  if (!submit.ok || typeof promptId !== "string" || promptId === "") {
    const detail =
      body.node_errors && Object.keys(body.node_errors).length > 0 ? JSON.stringify(body.node_errors) : `HTTP ${submit.status}`;
    return { ok: false, error: `后处理图被拒：${detail}` };
  }

  const started = Date.now();
  let file: ComfyVideoFile | null = null;
  while (Date.now() - started < POST_TIMEOUT_MS) {
    if (signal?.aborted) return { ok: false, error: "已取消" };
    const hist = await getJson<Record<string, ComfyHistoryEntry>>(`${base}/history/${promptId}`, signal);
    const entry = hist?.[promptId];
    if (entry) {
      if (entry.status?.status_str === "error") return { ok: false, error: errorOf(entry) || "后处理执行失败" };
      if (entry.status?.completed === true) {
        file = pickVideo(entry);
        if (file === null) return { ok: false, error: "后处理跑完了但没有 mp4" };
        break;
      }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  if (file === null) return { ok: false, error: `后处理等了 ${Math.round(POST_TIMEOUT_MS / 60000)} 分钟没出来` };

  const query = new URLSearchParams({
    filename: file.filename ?? "",
    subfolder: file.subfolder ?? "",
    type: file.type ?? "output",
  });
  const download = await fetch(`${base}/view?${query.toString()}`).catch((e: unknown) => e as Error);
  if (download instanceof Error) return { ok: false, error: `取后处理成品失败：${download.message}` };
  if (!download.ok) return { ok: false, error: `取后处理成品失败：HTTP ${download.status}` };
  return { ok: true, bytes: Buffer.from(await download.arrayBuffer()) };
}

/** 从一个 history 条目里找 `SaveVideo` 落下来的 mp4。 */
function pickVideo(entry: ComfyHistoryEntry): ComfyVideoFile | null {
  for (const node of Object.values(entry.outputs ?? {})) {
    for (const value of Object.values(node ?? {})) {
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        const file = item as ComfyVideoFile | null;
        if (file && typeof file.filename === "string" && file.filename.endsWith(".mp4")) return file;
      }
    }
  }
  return null;
}

/** 节点报错原文：比一句「生成失败」有用得多。 */
function errorOf(entry: ComfyHistoryEntry): string {
  for (const m of entry.status?.messages ?? []) {
    if (m[0] === "execution_error") {
      const body = (m[1] ?? {}) as { exception_message?: string; node_id?: string; node_type?: string };
      const msg = String(body.exception_message ?? "").trim();
      if (msg !== "") return `${body.node_type ?? "节点"} 报错：${msg}`;
    }
    if (m[0] === "execution_interrupted") return "ComfyUI 侧被中断";
  }
  return "";
}

/** 轮询专用：连不上就当空，不让一次网络抽风把已经提交的活丢掉。 */
async function getJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetch(url, { ...(signal ? { signal } : {}) }).catch(() => null);
  if (res === null || !res.ok) return null;
  return (await res.json().catch(() => null)) as T | null;
}

/**
 * 出一段带音轨的 mp4。
 *
 * 步骤：传图 → 提交节点图 → 守队列 → 取回 mp4 写盘。中途 abort 会把 ComfyUI
 * 队列里的活一起 interrupt，不然它会占着显存把下一次生成一起拖死。
 */
export async function generateComfyVideo(
  params: ComfyParams,
  target: ComfyTarget,
  env: NodeJS.ProcessEnv,
): Promise<ComfyResult> {
  const started = Date.now();
  const base = comfyBase(env);
  const signal = params.signal;
  const elapsed = () => Date.now() - started;

  const refs = (params.refs ?? []).slice(0, MAX_COMFY_REFS);
  const uploaded: string[] = [];
  for (const url of refs) {
    const img = decodeDataUrl(url, "image");
    if (img === null) return { ok: false, error: "参考图读不出来（只收图片的 data URL）", elapsedMs: elapsed() };
    if (signal?.aborted) return { ok: false, canceled: true, elapsedMs: elapsed() };
    const name = await uploadRef(base, img, signal);
    if (name === null) {
      return {
        ok: false,
        error: `参考图传不进 ComfyUI（${base}）：确认它开着，且 /upload/image 能通`,
        elapsedMs: elapsed(),
      };
    }
    uploaded.push(name);
  }

  const voices = (params.voices ?? []).slice(0, MAX_COMFY_VOICES);
  const uploadedVoices: string[] = [];
  for (const url of voices) {
    const clip = decodeDataUrl(url, "audio");
    // 声样读不出来不该把整片废掉：没声线时退回 native，让模型自己编声音。
    if (clip === null || signal?.aborted) continue;
    const name = await uploadRef(base, clip, signal);
    if (name !== null) uploadedVoices.push(name);
  }

  /**
   * 首帧单独上传：传不进去就直说，不能静静降级成「没首帧」——
   * 那样出片看着正常，实际开头根本没接上上一镜，比报错难查得多。
   */
  let uploadedFirst: string | undefined;
  if (typeof params.firstFrame === "string" && params.firstFrame !== "") {
    const img = decodeDataUrl(params.firstFrame, "image");
    if (img === null) return { ok: false, error: "首帧图读不出来（只收图片的 data URL）", elapsedMs: elapsed() };
    const name = await uploadRef(base, img, signal);
    if (name === null) {
      return { ok: false, error: `首帧传不进 ComfyUI（${base}）`, elapsedMs: elapsed() };
    }
    uploadedFirst = name;
  }

  /* 末帧同理：传不进去就报错，不能默默当成「没有末帧」。 */
  let uploadedLast: string | undefined;
  if (typeof params.lastFrame === "string" && params.lastFrame !== "") {
    const img = decodeDataUrl(params.lastFrame, "image");
    if (img === null) return { ok: false, error: "末帧图读不出来（只收图片的 data URL）", elapsedMs: elapsed() };
    const name = await uploadRef(base, img, signal);
    if (name === null) {
      return { ok: false, error: `末帧传不进 ComfyUI（${base}）`, elapsedMs: elapsed() };
    }
    uploadedLast = name;
  }

  /**
   * 开了后处理就把采样档压到 POST_GEN_RES：页面上的「清晰度」是交付档，不是采样档。
   * 关掉后处理时退回用户选的档位，否则等于凭空降画质。
   */
  const postOn = params.post !== false;
  const { width, height } = comfySize(postOn ? POST_GEN_RES : params.resolution, params.aspectRatio);
  const fps =
    typeof params.fps === "number" && Number.isFinite(params.fps) && params.fps > 0 ? params.fps : COMFY_FPS;
  const frames = comfyFrames(params.duration, fps);
  /** 默认走草稿 4 步：页面还没接开关，先把默认值拉快，不满意再显式传 8。 */
  const steps =
    typeof params.steps === "number" && Number.isFinite(params.steps) && params.steps > 0
      ? Math.min(COMFY_STEPS_FINAL, Math.trunc(params.steps))
      : COMFY_STEPS_DRAFT;
  const seed =
    typeof params.seed === "number" && Number.isFinite(params.seed)
      ? Math.trunc(params.seed)
      : Math.floor(Math.random() * 1e9);
  const graph = buildGraph({
    prompt: comfyPrompt(params.prompt, uploaded.length),
    images: uploaded,
    voices: uploadedVoices,
    width,
    height,
    frames,
    fps,
    steps,
    seed,
    prefix: `laji/${Date.now().toString(36)}`,
    ...(uploadedFirst === undefined ? {} : { firstFrame: uploadedFirst }),
    ...(uploadedLast === undefined ? {} : { lastFrame: uploadedLast }),
  });

  const submit = await fetch(`${base}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: graph, client_id: `laji-${seed}` }),
    ...(signal ? { signal } : {}),
  }).catch((e: unknown) => e as Error);
  if (submit instanceof Error) {
    return { ok: false, error: `连不上 ComfyUI（${base}）：${submit.message}`, elapsedMs: elapsed() };
  }
  const submitBody = (await submit.json().catch(() => ({}))) as {
    prompt_id?: string;
    node_errors?: Record<string, unknown>;
    error?: unknown;
  };
  const promptId = submitBody.prompt_id;
  if (!submit.ok || typeof promptId !== "string" || promptId === "") {
    const detail =
      submitBody.node_errors && Object.keys(submitBody.node_errors).length > 0
        ? JSON.stringify(submitBody.node_errors)
        : JSON.stringify(submitBody.error ?? {});
    return { ok: false, error: `ComfyUI 拒收这张节点图：${detail}`, elapsedMs: elapsed() };
  }

  let file: ComfyVideoFile | null = null;
  /** 真正开始执行的时间：排队不计入超时，否则批量出片时后面的镜像永远等不到位。 */
  let runStartedAt: number | null = null;
  let phase = "排队中";
  while (elapsed() < COMFY_TIMEOUT_MS) {
    if (signal?.aborted) {
      await fetch(`${base}/interrupt`, { method: "POST" }).catch(() => undefined);
      return { ok: false, canceled: true, elapsedMs: elapsed() };
    }
    const hist = await getJson<Record<string, ComfyHistoryEntry>>(`${base}/history/${promptId}`, signal);
    const entry = hist?.[promptId];
    if (entry) {
      if (entry.status?.status_str === "error") {
        return { ok: false, error: errorOf(entry) || "ComfyUI 执行失败（没有给出原因）", elapsedMs: elapsed() };
      }
      if (entry.status?.completed === true) {
        file = pickVideo(entry);
        if (file === null) return { ok: false, error: "ComfyUI 跑完了但没有 mp4 产物", elapsedMs: elapsed() };
        break;
      }
    }
    const queue = await getJson<{ queue_running?: unknown[]; queue_pending?: unknown[] }>(`${base}/queue`, signal);
    const isRunning = (queue?.queue_running ?? []).some((item) => Array.isArray(item) && item[1] === promptId);
    const isPending = (queue?.queue_pending ?? []).some((item) => Array.isArray(item) && item[1] === promptId);
    if (isRunning && runStartedAt === null) runStartedAt = Date.now();
    if (isRunning) phase = "执行中";
    else if (isPending) phase = "排队中";
    if (runStartedAt !== null && Date.now() - runStartedAt > COMFY_RUN_TIMEOUT_MS) {
      await fetch(`${base}/interrupt`, { method: "POST" }).catch(() => undefined);
      return {
        ok: false,
        error: `这一镜执行了 ${Math.round(COMFY_RUN_TIMEOUT_MS / 60000)} 分钟还没出片，已中止`,
        elapsedMs: elapsed(),
      };
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  if (file === null) {
    /* 最后一刻完工的单很多：循环条件一满足就退出，会把“刚跑完还没轮询到”误判成超时。
       退回前再问一次，认到就算它出了。 */
    const last = await getJson<Record<string, ComfyHistoryEntry>>(`${base}/history/${promptId}`, signal).catch(
      () => undefined,
    );
    const entry = last?.[promptId];
    if (entry?.status?.completed === true) file = pickVideo(entry);
  }
  if (file === null) {
    return {
      ok: false,
      error: `等了 ${Math.round(COMFY_TIMEOUT_MS / 3600000)} 小时仍 ${phase}：ComfyUI 前面排了太多镜`,
      elapsedMs: elapsed(),
    };
  }

  const query = new URLSearchParams({
    filename: file.filename ?? "",
    subfolder: file.subfolder ?? "",
    type: file.type ?? "output",
  });
  const download = await fetch(`${base}/view?${query.toString()}`).catch((e: unknown) => e as Error);
  if (download instanceof Error) return { ok: false, error: `取片失败：${download.message}`, elapsedMs: elapsed() };
  if (!download.ok) return { ok: false, error: `取片失败：HTTP ${download.status}`, elapsedMs: elapsed() };
  const rawBytes = Buffer.from(await download.arrayBuffer());
  await mkdir(path.dirname(target.abs), { recursive: true });

  /**
   * 补帧 + 超分是「锦上添花」：它挂了就交原片，不能把已经花了几十分钟才出来的
   * 成片报成失败。所以这里吞掉后处理的错误，只写进 note。
   */
  let outBytes = rawBytes;
  let postNote = "";
  if (params.post !== false) {
    const postOpts: ComfyPostOptions = {
      // 页面选的清晰度就是交付档位；生成阶段已经压到 480P，这里必须拉回去。
      targetResolution: params.resolution ?? POST_TARGET_RES,
      ...(params.post === undefined ? {} : params.post),
    };
    const mult =
      typeof postOpts.fpsMultiplier === "number" && Number.isFinite(postOpts.fpsMultiplier)
        ? postOpts.fpsMultiplier
        : POST_FPS_MULTIPLIER;
    const post = await postProcessVideo({
      base,
      bytes: rawBytes,
      fps,
      srcLong: Math.max(width, height),
      ...(params.aspectRatio === undefined ? {} : { aspectRatio: params.aspectRatio }),
      options: postOpts,
      ...(signal ? { signal } : {}),
    });
    if (post.ok) {
      outBytes = Buffer.from(post.bytes);
      postNote = `已补帧到 ${Math.round(fps * mult)}fps 并超分到 ${postOpts.targetResolution ?? POST_TARGET_RES} 档`;
    } else {
      postNote = `补帧/超分没跑成（${post.error}），先给你原片`;
    }
  }

  await writeFile(target.abs, outBytes);

  const notes = [
    uploaded.length === 0 ? "这条通道没收到参考图，按纯文字出的片" : "",
    postNote,
  ].filter((n) => n !== "");
  return {
    ok: true,
    relPath: target.rel,
    bytes: outBytes.length,
    elapsedMs: elapsed(),
    actualSecs: file.metadata?.duration ?? frames / fps,
    ...(notes.length > 0 ? { note: notes.join("；") } : {}),
  };
}
