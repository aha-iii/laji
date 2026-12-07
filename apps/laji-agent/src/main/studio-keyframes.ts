// 关键帧：一镜先出两张图（首帧 / 尾帧），再拿它们驱动视频。
//
// 为什么值得多花这一步：纯文字出片时，同一镜的每一段都是「重新想象一遍」，
// 段与段之间人物会悄悄变脸、机位会漂。给了首帧，第一段有锚点；给了尾帧，
// 最后一段知道要停在哪。中间的段靠上一段末帧接（见 studio-segment.ts）。

import { studioGenerateImage, type StudioImageResult } from "./studio-generate-image";

export type KeyframeKind = "first" | "last";

export interface KeyframeShot {
  id: string;
  /** 这一镜的画面描述 */
  prompt: string;
  /** 相对首帧，结尾时画面变在了哪里；不给就不出尾帧 */
  change?: string;
  /** 已经有了就跳过，重跑只补缺的那张 */
  firstRel?: string;
  lastRel?: string;
}

export interface KeyframeOptions {
  /** 风格前缀：拼在每张图前面，保证一集里几镜是一套色 */
  style?: string;
  model?: string;
  resolution?: string;
  aspectRatio?: string;
  /** 角色卡 / 场景卡，走参考图保证同一个人 */
  refs?: readonly string[];
  /** 落盘子目录（相对工作区），默认 `产物/关键帧` */
  dir?: string;
  signal?: AbortSignal;
  /** 每出一张就回调一次，界面能一张张亮起来 */
  onOne?: (id: string, out: { kind: KeyframeKind; relPath: string }) => void;
}

export interface KeyframeOutcome {
  id: string;
  firstRel?: string;
  lastRel?: string;
}

export interface KeyframeResult {
  done: KeyframeOutcome[];
  failed: { id: string; kind: KeyframeKind; error: string }[];
  canceled: boolean;
}

type ImageFn = typeof studioGenerateImage;

/**
 * 首帧 / 尾帧的提示词。
 *
 * 尾帧只写「变化了什么」，不重复首帧描述——两段几乎一样的文字会让模型交出
 * 两张几乎一样的图，插值出来的视频等于静止画面。
 */
export function keyframePrompts(input: {
  style?: string;
  prompt: string;
  change?: string;
}): { first: string; last: string | null } {
  const style = (input.style ?? "").trim();
  const body = input.prompt.trim();
  const change = (input.change ?? "").trim();
  const join = (...parts: string[]) => parts.filter((p) => p !== "").join("，");
  return {
    first: join(style, body),
    last: change === "" ? null : join(style, body, `结尾画面：${change}`),
  };
}

/** 文件名只留安全字符：id 里可能有 `/` 或空格，直接拼路径会写到别处去。 */
function safeName(id: string): string {
  const cleaned = id.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned === "" ? "shot" : cleaned.slice(0, 40);
}

/**
 * 按镜批量出关键帧。串行：本地出图一次一张，并发只会互相抢显存。
 *
 * 单张失败只记进 `failed`，整批不停——二十镜里坏一张，不该让其余十九张白等。
 */
export async function drawKeyframes(
  workspace: string,
  shots: readonly KeyframeShot[],
  options: KeyframeOptions,
  env: NodeJS.ProcessEnv,
  image: ImageFn = studioGenerateImage,
): Promise<KeyframeResult> {
  const dir = (options.dir ?? "产物/关键帧").replace(/\/+$/, "");
  const done: KeyframeOutcome[] = [];
  const failed: KeyframeResult["failed"] = [];

  for (const shot of shots) {
    if (options.signal?.aborted === true) return { done, failed, canceled: true };
    const prompts = keyframePrompts(shot);
    const outcome: KeyframeOutcome = { id: shot.id };
    if (shot.firstRel !== undefined) outcome.firstRel = shot.firstRel;
    if (shot.lastRel !== undefined) outcome.lastRel = shot.lastRel;

    const wanted: { kind: KeyframeKind; prompt: string; have?: string }[] = [];
    if (shot.firstRel === undefined) wanted.push({ kind: "first", prompt: prompts.first });
    if (prompts.last !== null && shot.lastRel === undefined) {
      wanted.push({ kind: "last", prompt: prompts.last });
    }

    for (const item of wanted) {
      const suffix = item.kind === "first" ? "首" : "尾";
      const out = (await image(
        workspace,
        {
          prompt: item.prompt,
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.resolution === undefined ? {} : { resolution: options.resolution }),
          ...(options.aspectRatio === undefined ? {} : { aspectRatio: options.aspectRatio }),
          ...(options.refs === undefined || options.refs.length === 0 ? {} : { refs: [...options.refs] }),
          filename: `${dir}/${safeName(shot.id)}-${suffix}.png`,
        },
        env,
        fetch,
        options.signal,
      )) as StudioImageResult;

      if (out.canceled === true) return { done, failed, canceled: true };
      if (!out.ok || out.relPath === undefined) {
        failed.push({ id: shot.id, kind: item.kind, error: out.error ?? "出图失败" });
        continue;
      }
      if (item.kind === "first") outcome.firstRel = out.relPath;
      else outcome.lastRel = out.relPath;
      options.onOne?.(shot.id, { kind: item.kind, relPath: out.relPath });
    }
    done.push(outcome);
  }

  return { done, failed, canceled: false };
}
