// 镜间接力：抽上一镜成片的末帧，当下一镜的起幅。
//
// 为什么非抽不可：一镜一条文生视频，每单开头都在重新想象画面。人物卡管得住脸、
// 场景卡管得住光，管不住「人站哪、朝哪、手里有什么」——那是构图，只有画面本身能传。
// 这里取的是真实末帧，不是再画一张，所以接得上就是像素级接得上。
//
// 抽不出来不算故障：退成本镜自己的首帧照样出片，只是这一剪会跳。理由要留下（note），
// 不能悄悄退——片子看着正常，实际根本没接上，比报错难查得多。

import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { resolveFfmpeg, runFfmpeg } from "./studio-ffmpeg";

/** 落盘目录：和关键帧分开放，改稿重画关键帧时不该把接力帧一起带走。 */
const RELAY_DIR = "产物/接力";
/** 参考图那条通道只收 4MB：近无损的 1080P PNG 一帧就能超，所以先缩到 1280 长边。 */
const RELAY_MAX_SIDE = 1280;
/** 缩完还超这个数的（细节极碎的镜头），再退一档。 */
const RELAY_SIZE_LIMIT = 3.6 * 1024 * 1024;

/** 文件名只留安全字符：jobId 里可能有 `/` 或空格，直接拼路径会写到别处去。 */
function safeTag(tag: string): string {
  const cleaned = tag.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned === "" ? "shot" : cleaned.slice(0, 60);
}

/** 认得出是视频的扩展名：账本里的 relPath 也可能是张图，抽不了帧。 */
const VIDEO_EXT = /\.(mp4|webm|mov|mkv)$/i;

export interface RelayOutcome {
  /** 末帧 PNG 的工作区相对路径 */
  rel?: string;
  error?: string;
}

export async function relayFrameFromVideo(input: {
  workspace: string;
  /** 上一镜的成片，工作区相对路径 */
  videoRel: string;
  /** 用来命名：只作文件名，不参与路径判断 */
  tag: string;
  env: NodeJS.ProcessEnv;
}): Promise<RelayOutcome> {
  const videoRel = input.videoRel.trim().replace(/^\/+/, "");
  if (videoRel === "") return { error: "上一镜没有成片" };
  if (!VIDEO_EXT.test(videoRel)) return { error: "上一镜的产物不是视频" };

  const rel = `${RELAY_DIR}/${safeTag(input.tag)}-末帧.png`;
  const abs = path.join(input.workspace, rel);
  await mkdir(path.dirname(abs), { recursive: true });

  const bin = resolveFfmpeg(input.env);
  if (bin === null) return { error: "找不到 ffmpeg，抽不出上一镜的末帧" };
  const videoAbs = path.join(input.workspace, videoRel);
  /* 取末尾 1 秒里的最后一帧，顺手缩到 1280 长边：参考图那条通道只收 4MB。 */
  const grab = (side: number) =>
    runFfmpeg(bin, [
      "-y",
      "-sseof",
      "-1",
      "-i",
      videoAbs,
      "-vf",
      `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`,
      "-update",
      "1",
      "-q:v",
      "2",
      abs,
    ]);

  let err = await grab(RELAY_MAX_SIDE);
  if (err === null) {
    const size = await stat(abs).then((s) => s.size).catch(() => 0);
    /* 缩了还超：人手退一档，别等参考图读取那边报「超过 4MB」。 */
    if (size > RELAY_SIZE_LIMIT) err = await grab(960);
  }
  return err === null ? { rel } : { error: err };
}

export interface AttachRelayResult<P> {
  /** 接力帧已就位时换成新的参数；否则原样返回 */
  params: P;
  /** 抽到的末帧，调用方可以拿它回给界面看 */
  relayed?: string;
  /** 没接上的原因：要落到这一单的 note 里，别让用户以为接了 */
  note?: string;
}

/**
 * 给一单挂上接力帧。
 *
 * 必须在**轮到这一单**时调用，不能提交时调用：队列是 FIFO 串行的，那时上一镜才刚跑完，
 * 账本里才有它的成片。
 */
export async function attachRelay<P extends { relayFrom?: string }>(
  workspace: string,
  params: P,
  results: readonly { jobId: string; ok: boolean; relPath?: string }[],
  env: NodeJS.ProcessEnv,
): Promise<AttachRelayResult<P>> {
  const from = (params.relayFrom ?? "").trim();
  if (from === "") return { params };

  const prev = results.find((r) => r.jobId === from);
  if (prev === undefined) return { params, note: "上一镜不在结果账本里，这一镜按本镜首帧出片" };
  if (!prev.ok || prev.relPath === undefined) return { params, note: "上一镜没出成片，这一镜按本镜首帧出片" };

  const out = await relayFrameFromVideo({ workspace, videoRel: prev.relPath, tag: from, env });
  if (out.rel === undefined) return { params, note: `接不上上一镜：${out.error ?? "抽帧失败"}` };
  return { params: { ...params, relayFrame: out.rel }, relayed: out.rel };
}
