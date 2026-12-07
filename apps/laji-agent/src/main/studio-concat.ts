// 一集的镜头拼成一条成片。
//
// 和「分段续拍」的拼接不是一回事：续拍是同一台引擎连出来的同尺寸段，
// 直接 concat 就接得上；这里是一集几十个各自出的镜头，尺寸、有无音轨都可能不一样，
// 所以每一路先进 scale+pad+setsar 归一化，再按帧序硬接（不走 concat demuxer，
// 它按时间戳接，各段都从 0 起算时会互相盖掉）。
//
// 缺镜不报错：没出片的镜头直接跳过，并把跳过的名字带回去，让界面说清「拼了几镜、少了哪几镜」。

import { copyFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { resolveFfmpeg, runFfmpeg } from "./studio-ffmpeg";
import { mlxSizeFor } from "./studio-generate-mlx";

export interface StudioConcatParams {
  /** 按分镜顺序排好的工作区相对路径；没出片的那几位传空串或干脆不传。 */
  parts?: readonly string[];
  /** 输出文件名（工作区相对）。不给就落到 `产物/成片-<时间戳>.mp4`。 */
  filename?: string;
  /**
   * 每镜的配音（工作区相对），和 `parts` 下标对齐；空串表示这一镜没人说话。
   * 给了这一路，H3 那条原声就当环境底压下去，配音叠在上面——
   * 画面和声音各出各的，台词才不用跟着镜头的 5 秒赶。
   */
  dubs?: readonly string[];
  /** 成片画布：跟生成时的画幅一致，镜头尺寸不齐时按它补齐。 */
  resolution?: string;
  aspectRatio?: string;
}

export type StudioConcatResult =
  | {
      ok: true;
      relPath: string;
      bytes: number;
      /** 真正拼进去的镜头数 */
      parts: number;
      /** 想拼但没找到文件/跳出工作区的那些，原样带回 */
      skipped: string[];
      note: string;
    }
  | { ok: false; error: string; skipped: string[] };

/** 工作区相对路径归一：去掉绝对前缀，任何一段是 `..` 就判为逃逸。 */
export function insideWorkspace(rel: string): string | null {
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (norm === "") return null;
  if (norm.split("/").some((seg) => seg === "..")) return null;
  return norm;
}

/** 某个相对路径能用就返回绝对路径，否则 null。 */
async function usableFile(workspace: string, raw: string): Promise<string | null> {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const norm = insideWorkspace(raw);
  if (norm === null) return null;
  const full = path.join(workspace, norm);
  try {
    const st = await stat(full);
    return st.isFile() && st.size > 0 ? full : null;
  } catch {
    return null;
  }
}

/**
 * 分出来哪些真能拼：文件在、不是空文件。剩下的原样报回去。
 * 配音跟着镜头走——这一镜拼不进去，它的配音也不该单独留下。
 */
async function usable(
  workspace: string,
  rels: readonly string[],
  dubRels: readonly string[] = [],
): Promise<{ abs: string[]; dubs: (string | null)[]; skipped: string[] }> {
  const abs: string[] = [];
  const dubs: (string | null)[] = [];
  const skipped: string[] = [];
  for (let i = 0; i < rels.length; i += 1) {
    const raw = rels[i]!;
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const full = await usableFile(workspace, raw);
    if (full === null) {
      skipped.push(raw);
      continue;
    }
    abs.push(full);
    dubs.push(await usableFile(workspace, dubRels[i] ?? ""));
  }
  return { abs, dubs, skipped };
}

/**
 * 拼成片。任何一步失败都把原因说清楚：找不到 ffmpeg、某一段读不了、编码器报错。
 *
 * 音轨分两种走法：先试「带声」（每路音量归一后一起接），只要有一段没音轨
 * 就退成纯视频——短剧的台词本来走字幕轨，静音成片比拼不出来好。
 */
export async function concatShots(
  workspace: string,
  params: StudioConcatParams,
  env: NodeJS.ProcessEnv = process.env,
): Promise<StudioConcatResult> {
  const { abs, dubs, skipped } = await usable(workspace, params.parts ?? [], params.dubs ?? []);
  if (abs.length === 0) {
    return { ok: false, error: "这一集还没有出片的镜头，没有可拼的", skipped };
  }

  const asked = (params.filename ?? "").trim();
  const rel =
    insideWorkspace(asked === "" ? `产物/成片-${Date.now().toString(36)}.mp4` : asked) ??
    `产物/成片-${Date.now().toString(36)}.mp4`;
  const outRel = rel.endsWith(".mp4") ? rel : `${rel}.mp4`;
  const outAbs = path.join(workspace, outRel);
  await mkdir(path.dirname(outAbs), { recursive: true });

  const bin = resolveFfmpeg(env);

  /**
   * 人声链：H3 的音频是模型顺带长出来的，低频轰隆、电平忽大忽小，台词本来就小声，
   * 听感就是「糊成一团」——切掉 90Hz 以下的隆隆、在 3kHz 提一点可懂度，
   * 再接 loudnorm 拉到 -16 LUFS（网络投放的常规范畴）。
   */
  const clarity = "highpass=f=90,equalizer=f=3000:t=q:w=1.2:g=2.5,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000";

  /** 环境底：有配音时 H3 那条原声只当现场垫音，压到 -9dB 上下。 */
  const AMB_GAIN = "0.35";
  /** 总线收尾：对白和环境混完再统一拉一次响度。 */
  const bus = "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000";

  // 只有一镜：画面不动直接 copy，但音轨还是要过一遍——有配音就把 H3 原声
  // 压成环境底再叠配音；没配音就走人声提亮。过不了（无音轨、ffmpeg 不在）才退回原样复制。
  if (abs.length === 1) {
    const dub = dubs[0] ?? null;
    const filter =
      dub === null
        ? `[0:a]${clarity}[a]`
        : `[0:a]aresample=48000,volume=${AMB_GAIN}[amb];` +
          `[1:a]aresample=48000,apad[vo];` +
          `[amb][vo]amix=inputs=2:duration=first:normalize=0,${bus}[a]`;
    const oneArgs = ["-y", "-i", abs[0]!];
    if (dub !== null) oneArgs.push("-i", dub);
    oneArgs.push(
      "-c:v",
      "copy",
      "-filter_complex",
      filter,
      "-map",
      "0:v",
      "-map",
      "[a]",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      outAbs,
    );
    const tuned = bin === null ? false : (await runFfmpeg(bin, oneArgs)) === null;
    if (!tuned) await copyFile(abs[0]!, outAbs);
    const st = await stat(outAbs);
    return {
      ok: true,
      relPath: outRel,
      bytes: st.size,
      parts: 1,
      skipped,
      note:
        !tuned
          ? "这一集只有一镜出片，原样当整集"
          : dub === null
            ? "这一集只有一镜出片，音轨过了人声提亮与响度归一"
            : "这一集只有一镜出片，配音叠进了环境底",
    };
  }

  if (bin === null) {
    return {
      ok: false,
      error: "找不到 ffmpeg：装一个（brew install ffmpeg）或放到 ~/.mlx-serve/bin/ffmpeg，否则多镜拼不成一条",
      skipped,
    };
  }

  const [w, h] = mlxSizeFor(params.resolution, params.aspectRatio);
  const n = abs.length;
  const norm = abs
    .map(
      (_, i) =>
        `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1[v${i}]`,
    )
    .join(";");
  const audio = abs.map((_, i) => `[${i}:a]aresample=48000,asetpts=N/SR/TB[a${i}]`).join(";");
  /**
   * concat 要求每条输入的 v/a 紧挨着给：`[v0][a0][v1][a1]`。
   * 先放完所有视频再放音频会报 media type mismatch，整条 attempts 直接失败。
   */
  const vacat = abs.map((_, i) => `[v${i}][a${i}]`).join("");
  /** 静音那一档只接画面，不能带音频 pad。 */
  const vonly = abs.map((_, i) => `[v${i}]`).join("");

  /**
   * 配音这一路：每镜先把 H3 原声压成环境底，再把这一镜的配音叠上去。
   * 长度以画面那条为准（`duration=first`）——所以台词多长都不影响镜头帧数，
   * 台词没说完顶多被切掉，不会把整集的镜头时长带偏。
   */
  const dubArgs: string[] = [];
  let layeredFilter: string | null = null;
  if (dubs.some((d) => d !== null)) {
    let nextIn = n;
    const per = abs.map((_, i) => {
      const amb = `[${i}:a]aresample=48000,volume=${AMB_GAIN}`;
      const dub = dubs[i] ?? null;
      if (dub === null) return `${amb}[m${i}]`;
      const k = nextIn;
      nextIn += 1;
      dubArgs.push("-i", dub);
      return `${amb}[e${i}];[${k}:a]aresample=48000,apad[d${i}];[e${i}][d${i}]amix=inputs=2:duration=first:normalize=0[m${i}]`;
    });
    const mcat = abs.map((_, i) => `[v${i}][m${i}]`).join("");
    layeredFilter = `${norm};${per.join(";")};${mcat}concat=n=${n}:v=1:a=1[v][ar];[ar]${bus}[a]`;
  }

  const attempts: { filter: string; maps: string[] }[] = [
    ...(layeredFilter === null
      ? []
      : [
          {
            filter: layeredFilter,
            maps: ["-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "192k"],
          },
        ]),
    {
      filter: `${norm};${audio};${vacat}concat=n=${n}:v=1:a=1[v][ar];[ar]${clarity}[a]`,
      maps: ["-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "192k"],
    },
    {
      filter: `${norm};${audio};${vacat}concat=n=${n}:v=1:a=1[v][a]`,
      maps: ["-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "192k"],
    },
    {
      filter: `${norm};${vonly}concat=n=${n}:v=1:a=0[v]`,
      maps: ["-map", "[v]", "-an"],
    },
  ];

  let lastErr = "";
  for (const attempt of attempts) {
    const args = ["-y"];
    for (const part of abs) args.push("-i", part);
    args.push(...dubArgs);
    args.push(
      "-filter_complex",
      attempt.filter,
      ...attempt.maps,
      "-r",
      "24",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-crf",
      "18",
      "-movflags",
      "+faststart",
      outAbs,
    );
    const err = await runFfmpeg(bin, args);
    if (err === null) {
      const st = await stat(outAbs).catch(() => null);
      if (st === null || st.size === 0) {
        return { ok: false, error: "ffmpeg 说成功了，但成片是空的", skipped };
      }
      return {
        ok: true,
        relPath: outRel,
        bytes: st.size,
        parts: n,
        skipped,
        note: `${n} 镜拼成一条${attempt.maps.includes("-an") ? "（没有音轨，静音）" : "（音轨过了人声提亮与响度归一）"}`,
      };
    }
    lastErr = err;
  }
  return { ok: false, error: `镜头拼不起来：${lastErr}`, skipped };
}
