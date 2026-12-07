// 分段续拍。
//
// 引擎一条最多 15s（H3）/ 8s（LTX），再长就 OOM。所以要 30 秒，只能拆成两段：
// 第一段正常出，从它的最后一帧接着生成第二段，最后把两段拼成一条。
// 续拍靠的是 first_frame_image——把上一段末帧喂回去，画面能接上。

import { readFile } from "node:fs/promises";
import { resolveFfmpeg, runFfmpeg } from "./studio-ffmpeg";

export interface SegmentLadder {
  min: number;
  step: number;
  max: number;
}

/** 向上吸附到梯子：宁可长一两帧，也别让某一段短于模型最少帧数。 */
export function snapUp(frames: number, ladder: SegmentLadder): number {
  const k = Math.ceil((frames - ladder.min) / ladder.step);
  const snapped = ladder.min + Math.max(0, k) * ladder.step;
  return Math.min(ladder.max, Math.max(ladder.min, snapped));
}

/**
 * 总帧数 → 每段帧数。
 *
 * 要的时长在单条上限内就只返回一段（这时续拍逻辑根本不会启动）。
 * 超了就把帧数均摊到 ceil(总/上限) 段，每段吸附到梯子上，最后一段吃掉余数。
 */
export function planSegments(totalFrames: number, ladder: SegmentLadder): number[] {
  const asked = Math.max(ladder.min, Math.round(totalFrames));
  if (asked <= ladder.max) return [snapUp(asked, ladder)];

  const count = Math.ceil(asked / ladder.max);
  const out: number[] = [];
  let left = asked;
  for (let i = 0; i < count; i += 1) {
    const rest = count - i;
    const share = Math.ceil(left / rest);
    const seg = snapUp(share, ladder);
    out.push(seg);
    left -= seg;
  }
  return out;
}

/** 抽一帧当续拍起点：取末尾 1 秒，只要 1 帧。 */
export async function extractLastFrame(input: {
  mp4: string;
  outPng: string;
  env: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const bin = resolveFfmpeg(input.env);
  if (bin === null) return "找不到 ffmpeg，没法从上一段抽末帧续拍";
  return runFfmpeg(bin, [
    "-y",
    "-sseof",
    "-1",
    "-i",
    input.mp4,
    "-update",
    "1",
    "-q:v",
    "2",
    input.outPng,
  ]);
}

/** 末帧 PNG → 裸 base64（引擎的 first_frame_image 收这个格式）。 */
export async function frameDataUrl(pngPath: string): Promise<string> {
  const buf = await readFile(pngPath);
  return buf.toString("base64");
}

/**
 * 拼段。
 *
 * 不用 concat demuxer：它是按时间戳接的，两段各自从 0 起算时会互相盖掉，
 * 实测 20 秒的片子只拼出 6 秒。改用 concat 滤镜，按帧顺序硬接，不认时间戳。
 * 先试带声，某段没音轨就退成纯视频。
 */
export async function concatVideos(input: {
  parts: string[];
  out: string;
  env: NodeJS.ProcessEnv;
  fps?: number;
}): Promise<string | null> {
  const bin = resolveFfmpeg(input.env);
  if (bin === null) return "找不到 ffmpeg，没法把分段拼成一条";
  if (input.parts.length === 1) return null;

  const fps = String(input.fps ?? 24);
  const joins = input.parts.map((_, i) => `[${i}:v][${i}:a]`).join("");
  const videoOnly = input.parts.map((_, i) => `[${i}:v]`).join("");

  const attempts: { filter: string; maps: string[] }[] = [
    {
      filter: `${joins}concat=n=${input.parts.length}:v=1:a=1[v][a]`,
      maps: ["-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "192k"],
    },
    {
      filter: `${videoOnly}concat=n=${input.parts.length}:v=1:a=0[v]`,
      maps: ["-map", "[v]", "-an"],
    },
  ];

  let lastErr = "";
  for (const attempt of attempts) {
    const args = ["-y"];
    for (const part of input.parts) args.push("-i", part);
    args.push(
      "-filter_complex",
      attempt.filter,
      ...attempt.maps,
      "-r",
      fps,
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-crf",
      "18",
      "-movflags",
      "+faststart",
      input.out,
    );
    const err = await runFfmpeg(bin, args);
    if (err === null) return null;
    lastErr = err;
  }
  return `分段拼不起来：${lastErr}`;
}
