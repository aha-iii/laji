// 局部重拍：把这一镜的某一帧改一处，再拿改好的帧重新起拍。
//
// provider 的视频接口只有 prompt / 首尾帧 / 参考图，没有「蒙版」这种字段
// （OpenRouter 的视频与图像两套接口都没有 mask 参数），所以「只改选区」这件事
// 不能指望模型：这里分三步自己保证——
//   1. 从成片里抽一帧当底图；
//   2. 让图像模型按指令重画整帧；
//   3. 有蒙版就把重画结果只贴回选区，选区外保留原像素。
// 合成好的帧交给视频环节当首帧（frame_images[first_frame]），旧成片不受影响。

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveFfmpeg, runFfmpeg } from "./studio-ffmpeg";
import { studioGenerateImage } from "./studio-generate-image";

export interface ReframeParams {
  /** 哪一镜：只用来拼文件名，不影响生成。 */
  shotId: string;
  /** 当前成片（工作区相对路径）。给了 frameRel 时可以不传。 */
  videoRel?: string;
  /** 从成片的第几秒抽帧，默认 0（首帧）。 */
  atSec?: number;
  /** 已经有现成的底图时直接用，省一次抽帧。 */
  frameRel?: string;
  /** 这次要改什么，例如「把背景换成雨夜，其余不变」。 */
  instruction: string;
  /** 蒙版 PNG 的 data URL：白色 = 可以改，黑色 = 保持原样。不传就是整帧重画。 */
  maskDataUrl?: string;
  model?: string;
  resolution?: "480p" | "720p" | "1080p" | "4K";
  aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
  /** 角色 / 场景参考图，排在底图后面一起喂给出图模型。 */
  refs?: string[];
  /** 产物目录，默认 `产物/局部重拍`。 */
  dir?: string;
}

export interface ReframeResult {
  ok: boolean;
  /** 抽出来的原始帧。 */
  frameRel?: string;
  /** 模型按指令重画出来的整帧。 */
  editedRel?: string;
  /** 最终要拿去当首帧的那张：有蒙版就是合成结果，没有就等于 editedRel。 */
  composedRel?: string;
  error?: string;
  canceled?: boolean;
}

/** 文件名只留安全字符：id 里可能有 `/` 或空格，直接拼路径会写到别处去。 */
function safeName(id: string): string {
  const cleaned = String(id ?? "")
    .replace(/[^\w-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned === "" ? "shot" : cleaned.slice(0, 40);
}

/** 只认 PNG 的 data URL：前端 canvas 导出的就是它，别的格式当没给。 */
function maskBytes(dataUrl: string): Buffer | null {
  const hit = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  return hit === null ? null : Buffer.from(hit[1] ?? "", "base64");
}

/** 绝对路径 → 工作区相对路径，正斜杠。 */
function relOf(workspace: string, abs: string): string {
  return path.relative(workspace, abs).split(path.sep).join("/");
}

/**
 * 抽一帧出来。`atSec` 夹在成片时长里由调用方决定，这里只保证不吃负数。
 */
async function extractFrame(
  workspace: string,
  bin: string,
  videoRel: string,
  atSec: number,
  targetAbs: string,
): Promise<string | null> {
  const videoAbs = path.join(workspace, videoRel);
  const at = Number.isFinite(atSec) && atSec > 0 ? atSec : 0;
  const args = [
    "-y",
    // -ss 放在 -i 前面：走关键帧快进，比解码到目标时间快得多。
    "-ss",
    String(at),
    "-i",
    videoAbs,
    "-frames:v",
    "1",
    "-q:v",
    "2",
    targetAbs,
  ];
  const err = await runFfmpeg(bin, args);
  return err === null ? null : err;
}

/**
 * 把重画过的帧只贴回蒙版选区。
 *
 * `alphamerge` 拿蒙版当 alpha，再 `overlay` 到原帧上：蒙版外 alpha=0，
 * 原帧像素原样留着。三件事得在这里摆平：
 *   - 重画帧和蒙版的尺寸不一定等于原帧，先用 `scale2ref` 对齐；
 *   - 蒙版要先做一次轻模糊，否则选区边缘是一条硬边；
 *   - `scale2ref` 的参考输出必须被消费，否则 ffmpeg 报未连接，用 `nullsink` 丢掉。
 */
async function composeWithMask(
  bin: string,
  baseAbs: string,
  editedAbs: string,
  maskAbs: string,
  targetAbs: string,
): Promise<string | null> {
  const filter = [
    "[0:v]split=2[base][ref]",
    "[1:v]format=rgba[ed0]",
    "[ed0][ref]scale2ref=w=ref_w:h=ref_h[ed][ref2]",
    "[2:v]format=gray[mg0]",
    "[mg0][ref2]scale2ref=w=ref_w:h=ref_h[mg][ref3]",
    "[ref3]nullsink",
    "[mg]boxblur=2[m]",
    "[ed][m]alphamerge[fg]",
    "[base][fg]overlay=0:0:format=auto[out]",
  ].join(";");
  const err = await runFfmpeg(bin, [
    "-y",
    "-i",
    baseAbs,
    "-i",
    editedAbs,
    "-i",
    maskAbs,
    "-filter_complex",
    filter,
    "-map",
    "[out]",
    "-frames:v",
    "1",
    targetAbs,
  ]);
  return err === null ? null : err;
}

/**
 * 局部重拍的一整跳：抽帧 → 改帧 → （有蒙版就）合成。
 *
 * 只负责「拿到一张可以当首帧的新图」；真正重跑视频由调用方拿着
 * `composedRel` 走原来的生成链路，这样新产物照旧落成这一镜的新 take，
 * 旧版不会被覆盖。
 */
export async function reframeShot(
  workspace: string,
  params: ReframeParams,
  env: NodeJS.ProcessEnv = process.env,
  image: typeof studioGenerateImage = studioGenerateImage,
): Promise<ReframeResult> {
  const instruction = String(params.instruction ?? "").trim();
  if (instruction === "") return { ok: false, error: "先写清楚这一帧要改什么" };

  const dir = (params.dir ?? "产物/局部重拍").replace(/\/+$/, "");
  const stem = safeName(params.shotId);
  const bin = resolveFfmpeg(env);
  const outDir = path.join(workspace, dir);
  await mkdir(outDir, { recursive: true });

  let frameRel = (params.frameRel ?? "").trim();
  if (frameRel === "") {
    const videoRel = (params.videoRel ?? "").trim();
    if (videoRel === "") return { ok: false, error: "这一镜还没有成片，也没有可用的底图" };
    if (bin === null) return { ok: false, error: "找不到 ffmpeg，抽不了帧" };
    const frameAbs = path.join(outDir, `${stem}-frame.png`);
    const err = await extractFrame(workspace, bin, videoRel, params.atSec ?? 0, frameAbs);
    if (err !== null) return { ok: false, error: `抽帧失败：${err.slice(0, 300)}` };
    frameRel = relOf(workspace, frameAbs);
  }
  const frameAbs = path.join(workspace, frameRel);

  // 底图排第一张参考：出图模型看到「这张图 + 这条指令」才知道是在改它。
  const refs = [frameRel, ...(params.refs ?? []).filter((r) => String(r ?? "").trim() !== "")];
  const edited = await image(
    workspace,
    {
      prompt: instruction,
      refs,
      filename: `${dir}/${stem}-edit.png`,
      ...(params.model === undefined ? {} : { model: params.model }),
      ...(params.resolution === undefined ? {} : { resolution: params.resolution }),
      ...(params.aspectRatio === undefined ? {} : { aspectRatio: params.aspectRatio }),
    },
    env,
    fetch,
  );
  if (edited.canceled === true) return { ok: false, frameRel, canceled: true, error: "已取消" };
  if (!edited.ok || edited.relPath === undefined) {
    return { ok: false, frameRel, error: edited.error ?? "改帧失败" };
  }
  const editedRel = edited.relPath;
  const editedAbs = path.join(workspace, editedRel);

  const mask = (params.maskDataUrl ?? "").trim();
  if (mask === "") return { ok: true, frameRel, editedRel, composedRel: editedRel };

  const bytes = maskBytes(mask);
  if (bytes === null) return { ok: false, frameRel, editedRel, error: "蒙版不是 PNG data URL" };
  if (bin === null) return { ok: false, frameRel, editedRel, error: "找不到 ffmpeg，合成不了蒙版" };

  const maskAbs = path.join(outDir, `${stem}-mask.png`);
  await writeFile(maskAbs, bytes);
  const composedAbs = path.join(outDir, `${stem}-composed.png`);
  const err = await composeWithMask(bin, frameAbs, editedAbs, maskAbs, composedAbs);
  if (err !== null) return { ok: false, frameRel, editedRel, error: `合成失败：${err.slice(0, 300)}` };

  return { ok: true, frameRel, editedRel, composedRel: relOf(workspace, composedAbs) };
}
