// 长时长的入口：超过单条上限就拆段续拍，再把各段拼成一条。
//
// 依赖是单向的：这里调 studio-generate-mlx 的单段生成，反过来不 import，
// 免得两个模块互相拉扯。

import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { estimateVideoGb } from "./studio-budget";
import {
  framesFor,
  generateMlxVideo,
  ladderOf,
  mlxModelId,
  mlxSizeFor,
  RES_ORDER,
  type MlxEncoder,
  type MlxVideoParams,
  type MlxVideoResult,
} from "./studio-generate-mlx";
import { availableGb } from "./studio-budget";
import { concatVideos, extractLastFrame, frameDataUrl, type SegmentLadder, snapUp } from "./studio-segment";
import type { MlxHttp } from "./mlx-http";

const FPS = 24;

/** 拆段上限。再长就不是「一条片子」了，该拆镜头，不然一段全链跑下来一小时起步。 */
const MAX_SEGMENTS = 6;

/**
 * 在给定画布偏好下，一条最多能装多少帧。
 *
 * 分辨率从想要的档往下退，帧数从模型上限往下减，第一个装得下的就是它的容量。
 * 这一步很关键：拆段要按「一段装多少帧」反推段数，而不是把帧数砍到装下为止
 *——后者会把用户要的 20 秒默默出成 6 秒。
 */
export function capacityFrames(input: {
  resolution: string | undefined;
  aspectRatio: string | undefined;
  ladder: SegmentLadder;
  budgetGb: number;
}): { frames: number; resolution: string; width: number; height: number } | null {
  const asked = (input.resolution ?? "720p").trim().toLowerCase();
  const at = RES_ORDER.indexOf(asked as (typeof RES_ORDER)[number]);
  for (const resolution of RES_ORDER.slice(at >= 0 ? at : 1)) {
    const [width, height] = mlxSizeFor(resolution, input.aspectRatio);
    for (let frames = input.ladder.max; frames >= input.ladder.min; frames -= input.ladder.step) {
      if (estimateVideoGb({ width, height, frames }).gb <= input.budgetGb) {
        return { frames, resolution, width, height };
      }
    }
  }
  return null;
}

/**
 * 总帧数 → 每段帧数，每段不超过这一段能装的帧数。
 *
 * 段数由容量决定，总时长由段数补回来：装不下就多跑一段，不缩短片子。
 */
export function planByCapacity(totalFrames: number, ladder: SegmentLadder, cap: number): number[] {
  const limit = Math.min(ladder.max, Math.max(ladder.min, cap));
  const count = Math.max(1, Math.ceil(totalFrames / limit));
  const out: number[] = [];
  let left = totalFrames;
  for (let i = 0; i < count; i += 1) {
    const rest = count - i;
    const share = Math.ceil(left / rest);
    const seg = Math.min(limit, Math.max(ladder.min, snapUp(share, ladder)));
    out.push(seg);
    left -= seg;
  }
  return out;
}

/**
 * 按需拆段的生成入口。
 *
 * 单条上限内原样走一次；超了就把总帧数均摊成几段，每段拿上一段的末帧当首帧
 * 续拍，最后 concat 成一条。任何一段失败都当场止住，并说清是第几段。
 */
export async function generateMlxVideoSegmented(
  params: MlxVideoParams,
  target: { rel: string; abs: string },
  env: NodeJS.ProcessEnv,
  http?: MlxHttp,
  encode?: MlxEncoder,
): Promise<MlxVideoResult> {
  const ladder = ladderOf(mlxModelId(params.model, env));
  const wanted = framesFor(params.duration);
  const cap = capacityFrames({
    resolution: params.resolution,
    aspectRatio: params.aspectRatio,
    ladder,
    budgetGb: availableGb(),
  });
  // 看上去只看帧数是不够的：13 秒没超过单段上限（15 秒），但当前显存只装得下 3 秒。
  // 装不下就拆段续拍，不能把时长砍短交差——容量这一层比 ladder.max 严。
  if (cap !== null && wanted <= cap.frames) return generateMlxVideo(params, target, env, http, encode);

  const started = Date.now();
  if (cap === null) {
    return {
      ok: false,
      error: "显存连最小一帧都装不下：先把其他占显存的程序关掉再试",
      elapsedMs: Date.now() - started,
    };
  }
  const segments = planByCapacity(wanted, ladder, cap.frames);
  if (segments.length > MAX_SEGMENTS) {
    // 封顶按当前容量算而不是模型上限：显存紧张时容量才是真上限，拿 90 秒的磕去拒 13 秒就自相矛盾了。
    const perSeg = (cap.frames / FPS).toFixed(1);
    const ceiling = ((cap.frames * MAX_SEGMENTS) / FPS).toFixed(1);
    return {
      ok: false,
      error: `本机显存现在一条只能出 ${perSeg} 秒，${MAX_SEGMENTS} 段封顶约 ${ceiling} 秒；把镜头拆短，或关掉其他占显存的程序再试`,
      elapsedMs: Date.now() - started,
    };
  }
  // 画布锁在第一轮选中的档：续拍的段都跟它一样，拼起来才不会一帧大一帧小。
  const locked = { resolution: cap.resolution };
  const { lastFrame: keyframeLast, ...rest } = params;
  const dir = await mkdtemp(path.join(tmpdir(), "laji-seg-"));
  const parts: string[] = [];
  const notes: string[] = [];
  let lastFrame: string | undefined;
  try {
    for (let i = 0; i < segments.length; i += 1) {
      if (params.signal?.aborted === true) {
        return { ok: false, canceled: true, error: "已取消", elapsedMs: Date.now() - started };
      }
      const frames = segments[i] ?? ladder.min;
      const partAbs = path.join(dir, `seg-${i + 1}.mp4`);
      const seg = await generateMlxVideo(
        {
          ...rest,
          ...locked,
          refs: i === 0 ? params.refs : lastFrame === undefined ? [] : [lastFrame],
          ...(i === 0 ? {} : { refMode: "首帧" }),
          // 尾帧只给最后一段：中间段给尾帧会把画面提前拉过去。
          ...(i === segments.length - 1 && keyframeLast !== undefined ? { lastFrame: keyframeLast } : {}),
        },
        { rel: `${target.rel}#${i + 1}`, abs: partAbs },
        env,
        http,
        encode,
        frames,
      );
      if (seg.ok !== true) {
        return {
          ok: false,
          ...(seg.canceled === true ? { canceled: true } : {}),
          error: `第 ${i + 1}/${segments.length} 段没出成：${seg.error ?? "未知原因"}`,
          elapsedMs: Date.now() - started,
        };
      }
      if (seg.note !== undefined) notes.push(seg.note);
      parts.push(partAbs);
      if (i === segments.length - 1) continue;

      const png = path.join(dir, `last-${i + 1}.png`);
      const err = await extractLastFrame({ mp4: partAbs, outPng: png, env });
      if (err !== null) {
        return {
          ok: false,
          error: `第 ${i + 1} 段末帧取不到，没法续拍：${err.slice(0, 300)}`,
          elapsedMs: Date.now() - started,
        };
      }
      lastFrame = `data:image/png;base64,${await frameDataUrl(png)}`;
    }

    // 分段产物写在临时目录里，最后这一发才写回工作区——目录得先建好。
    await mkdir(path.dirname(target.abs), { recursive: true });
    const joined = await concatVideos({
      parts,
      out: target.abs,
      env,
      fps: FPS,
    });
    if (joined !== null) return { ok: false, error: joined, elapsedMs: Date.now() - started };

    const bytes = await stat(target.abs).then((s) => s.size).catch(() => 0);
    const total = segments.reduce((a, b) => a + b, 0);
    const secs = (total / FPS).toFixed(1);
    // 画布被显存退档时要说：时长保住了，但清晰度没保住。
    const asked = (params.resolution ?? "").trim().toLowerCase();
    const canvas = asked !== "" && asked !== cap.resolution ? `（显存只装得下 ${cap.resolution.toUpperCase()}，画布按它锁）` : "";
    const tail = notes[0] === undefined ? "" : `，${notes[0]}`;
    return {
      ok: true,
      relPath: target.rel,
      bytes,
      actualSecs: total / FPS,
      elapsedMs: Date.now() - started,
      note: `分 ${segments.length} 段续拍拼成一条（共 ${secs} 秒）${canvas}${tail}`,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
