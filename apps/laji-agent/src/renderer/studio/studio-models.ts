/**
 * 模型清单：界面上能选什么，以及这些选项给人看叫什么。
 *
 * 单独一个文件是为了避开循环依赖——`store.ts`（生成记录的参数摘要）和
 * `StudioSubViews.tsx`（输入卡、模型弹层）都要读这张表。
 *
 * `id` 是真正传给主进程的值，内部标识（「本地 · …」）不外露；界面上只显示 `label`。
 */

/** 输入卡上「当前视频模型」的可选项。 */
export const VIDEO_MODELS = [
  { id: "本地 · ComfyUI（H3 参考）", label: "MiniMax H3 · 多图参考", sub: "本机 ComfyUI · 带音轨、几个人各对各的脸" },
  { id: "本地 · MiniMax（MLX）", label: "MiniMax H3", sub: "质量高、慢一倍" },
] as const;

/**
 * 图片模型：`id` 同样直接交给主进程，由 `studio-generate-image` 翻成 provider slug。
 *
 * 只列真能出图的：名字在主进程的 `MODEL_SLUGS` 里没有对应，选了就一定会在
 * 第一跳被拒，摆出来等于骗人。
 */
export const IMAGE_MODELS = [
  { id: "本地 · Qwen-Image（MLX）", label: "Qwen-Image 2.1", sub: "免费、不用 key" },
  { id: "GPT-Image 1", label: "OpenAI GPT-Image 1", sub: "云端 · 出字最准" },
  { id: "Seedream 4.5", label: "即梦 Seedream 4.5", sub: "云端 · 即梦 · 支持 4K" },
  { id: "Gemini 2.5 Flash Image", label: "Gemini 2.5 Flash Image", sub: "云端 · 快" },
] as const;

/**
 * 音频模型：现在一个都没有——本机三条都是图/片，云端那条接口也不出声。
 * 留空数组是故意的：`PopModel` 看到空表就写「暂无模型」，比退成视频清单糊弄人诚实。
 */
export const AUDIO_MODELS = [] as const;

/** 模型 id → 显示名。认不出来的原样返回，不编一个名字出来。 */
export const MODEL_LABELS: Record<string, string> = Object.fromEntries(
  [...VIDEO_MODELS, ...IMAGE_MODELS].map((m) => [m.id, m.label]),
);

/** 界面上一律走这个：`id` 里的内部标识（如「本地 · MiniMax（MLX）」）不直接摆给人看。 */
export function modelLabel(id: string): string {
  return MODEL_LABELS[id] ?? id;
}
