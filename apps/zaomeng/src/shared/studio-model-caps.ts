// 创造模式模型的「自身属性」：能出什么、吃不吃参考、一次能出几张。
//
// 这份表是主进程和渲染层共用的唯一真相：界面按它决定摆不摆参考位、摆几个；
// 主进程按它在发请求前拦下不该发的参数（比等接口回 400 早一步，错误信息也说人话）。
//
// 加新模型时只改这里 + 界面那份清单的显示名，不要在 UI 里写 if 判断模型名。

export type StudioOutputKind = "image" | "video" | "audio";

export interface StudioRefCaps {
  /** 哪些素材能当参考。 */
  accepts: StudioOutputKind[];
  /** 一次最多送几个。 */
  max: number;
}

export interface StudioModelCaps {
  /** 这个模型能出什么；空数组表示只能当参考、不能出东西。 */
  outputs: StudioOutputKind[];
  /** `null` = 不吃参考，界面就别摆参考位。 */
  refs: StudioRefCaps | null;
  /** 一次请求最多出几个（本机引擎恒为 1）。 */
  batch: number;
}

const IMAGE_REF_4: StudioRefCaps = { accepts: ["image"], max: 4 };
const IMAGE_REF_1: StudioRefCaps = { accepts: ["image"], max: 1 };

/**
 * 键是工作台里的模型显示名（`IMAGE_MODELS` / `VIDEO_MODELS` 的 `id`）。
 *
 * 云端那几条的参考上限按 provider 的 `input_references` 能力给：OpenRouter 的图片
 * 接口收数组，这里取 4 张的上限是为了别让人一次烧掉太多算力，不是接口硬限。
 */
export const STUDIO_MODEL_CAPS: Record<string, StudioModelCaps> = {
  // ---- 出图 ----
  "本地 · Qwen-Image（MLX）": { outputs: ["image"], refs: IMAGE_REF_4, batch: 1 },
  "GPT-Image 1": { outputs: ["image"], refs: IMAGE_REF_4, batch: 1 },
  "Seedream 4.5": { outputs: ["image"], refs: IMAGE_REF_4, batch: 1 },
  "Gemini 2.5 Flash Image": { outputs: ["image"], refs: IMAGE_REF_4, batch: 1 },

  // ---- 出片 ----
  // 本地两条只把第一张图当首帧/尾帧，多给的那几张送不进去。
  "本地 · LTX（MLX）": { outputs: ["video"], refs: IMAGE_REF_1, batch: 1 },
  "本地 · MiniMax（MLX）": { outputs: ["video"], refs: IMAGE_REF_1, batch: 1 },
  "Seedance 2.0": { outputs: ["video"], refs: IMAGE_REF_1, batch: 1 },
};

/** 小写别名：主进程拿到的是 slug / 模型 id，界面拿到的是显示名。 */
const ALIASES: Record<string, string> = {
  "qwen-image-2.1-mlx-serve-4bit": "本地 · Qwen-Image（MLX）",
  "gpt-image-1": "GPT-Image 1",
  "seedream 4": "Seedream 4.5",
  "ltx-2.5-mlx-serve-4bit": "本地 · LTX（MLX）",
  "minimax-h3-fl2va-mlx-serve-4bit": "本地 · MiniMax（MLX）",
  "seedance 2.0 mini": "Seedance 2.0",
};

/** 查这份模型的属性；认不出来返回 `null`（调用方按「保守：不吃参考」处理）。 */
export function studioModelCaps(modelId: string | undefined): StudioModelCaps | null {
  const name = (modelId ?? "").trim();
  if (name === "") return null;
  const direct = STUDIO_MODEL_CAPS[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  const hit = STUDIO_MODEL_CAPS[lower];
  if (hit !== undefined) return hit;
  const alias = ALIASES[lower];
  if (alias !== undefined) return STUDIO_MODEL_CAPS[alias] ?? null;
  // 名字就是 provider slug（`openai/gpt-image-1`）：取最后一段再查一次（原名和别名都试）。
  const tail = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : "";
  if (tail === "") return null;
  return STUDIO_MODEL_CAPS[tail] ?? STUDIO_MODEL_CAPS[ALIASES[tail] ?? ""] ?? null;
}

/** 这个模型吃不吃参考；认不出来的模型一律当不吃。 */
export function studioRefCaps(modelId: string | undefined): StudioRefCaps | null {
  return studioModelCaps(modelId)?.refs ?? null;
}

/** 能不能出这一类东西（界面用它决定某个入口摆不摆）。 */
export function studioOutputs(modelId: string | undefined, kind: StudioOutputKind): boolean {
  return studioModelCaps(modelId)?.outputs.includes(kind) ?? false;
}
