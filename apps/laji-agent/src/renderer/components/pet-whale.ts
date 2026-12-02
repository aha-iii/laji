/**
 * 大肥鱼「原版」精灵渲染层 —— 移植自 YunYueSama/codex-deepseek-pet 的 src/renderer/app.js。
 *
 * 作者：YunYueSama
 * 仓库：https://github.com/YunYueSama/codex-deepseek-pet
 * 许可：大肥鱼项目署名许可 1.0（可商用，须署名并注明经过修改）
 * 本文件为移植改编版：改为 TS、只加载本仓库裁剪后的图集、绘制到固定尺寸的画布。
 *
 * 与旧的 DOM 图集方案的关键差别：
 * - 角色永远画在自己的盒子里，底部对齐，不会像背景图那样溢出到窗口外；
 * - 采样按时间定位而不是按帧计数累加，掉帧不会回退成上一帧（不抽搐）；
 * - 每帧只画一张完整实像，不存在两层图叠加造成的抖动观感。
 */

import idleFrontSrc from "../assets/pets/whale/idle-front.png";
import walkSrc from "../assets/pets/whale/inbetween-walk.png";
import jumpSrc from "../assets/pets/whale/inbetween-jump.png";
import turnSrc from "../assets/pets/whale/motion-turn.png";
import denseIdleSrc from "../assets/pets/whale/dense-idle.png";
import waveSrc from "../assets/pets/whale/dense-wave.png";
import eatSrc from "../assets/pets/whale/dense-eat.png";
import danceSrc from "../assets/pets/whale/dense-dance.png";
import sleepSrc from "../assets/pets/whale/dense-sleep.png";
import sneakSrc from "../assets/pets/whale/dense-sneak.png";
import { CLIPS, columnsOf, sample, resolveActionName, type MotionPose } from "./pet-motion";

const SOURCES: Record<string, string> = {
  "idle-front": idleFrontSrc,
  "inbetween-walk": walkSrc,
  "inbetween-jump": jumpSrc,
  "motion-turn": turnSrc,
  "dense-idle": denseIdleSrc,
  "dense-wave": waveSrc,
  "dense-eat": eatSrc,
  "dense-dance": danceSrc,
  "dense-sleep": sleepSrc,
  "dense-sneak": sneakSrc,
};

/** atlas → frame → 预解码位图。上游用同一思路避免大图每帧重复上传纹理。 */
const frames: Record<string, Record<number, ImageBitmap>> = {};
let ready = false;
let loading: Promise<void> | null = null;

const DEFAULT_ATLAS = "idle-front";

/** 已就绪的图集名集合，交给采样器做回落判断。 */
export function whaleAtlases(): ReadonlySet<string> {
  return new Set(Object.keys(frames));
}

export function whaleReady(): boolean {
  return ready;
}

/** 动作表里实际会用到哪些帧；只切这些，不整张图集常驻显存。 */
function neededFrames(atlas: string): number[] {
  const set = new Set<number>();
  for (const clip of Object.values(CLIPS)) {
    if (clip.atlas !== atlas) continue;
    for (const frame of clip.frames) set.add(frame);
  }
  set.add(0);
  /* idle-front 第二格是闭眼帧，靠 blink 强度叠上去，动作表里不会引用到。 */
  if (atlas === DEFAULT_ATLAS) set.add(1);
  return [...set].sort((a, b) => a - b);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`图集加载失败：${src}`));
    img.src = src;
  });
}

export function loadWhale(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    /* 先只解默认图集：站姿一到就能画，不必等十几张 2048×4096 全部切完。 */
    const order = [DEFAULT_ATLAS, ...Object.keys(SOURCES).filter((name) => name !== DEFAULT_ATLAS)];
    for (const atlas of order) {
      const src = SOURCES[atlas];
      if (!src) continue;
      try {
        const img = await loadImage(src);
        const columns = columnsOf(atlas);
        const cell = img.width / columns;
        const sheet: Record<number, ImageBitmap> = {};
        for (const frame of neededFrames(atlas)) {
          const sx = (frame % columns) * cell;
          const sy = Math.floor(frame / columns) * cell;
          if (sy + cell > img.height) continue;
          /* 直接从 Image 切片：中间再开一张整图画布会让显存翻倍。 */
          sheet[frame] = await createImageBitmap(img, sx, sy, cell, cell, { premultiplyAlpha: "none" });
        }
        frames[atlas] = sheet;
        if (atlas === DEFAULT_ATLAS) ready = true;
      } catch (error) {
        /* 单张图集失败不拖累其它动作：缺的那个由采样器回落默认图集。 */
        console.warn(`[pet-whale] 图集 ${atlas} 加载失败`, error);
      }
    }
  })();
  return loading;
}

function bitmapFor(pose: MotionPose): ImageBitmap | null {
  const sheet = frames[pose.atlas];
  const direct = sheet?.[pose.frame];
  if (direct) return direct;
  for (const frame of CLIPS[pose.atlas]?.frames ?? [0]) {
    const fallback = sheet?.[frame];
    if (fallback) return fallback;
  }
  const idle = frames[DEFAULT_ATLAS]?.[0];
  return idle ?? null;
}

export interface DrawSize {
  /** 角色盒子的显示宽度（CSS px）。 */
  width: number;
  /** 角色盒子的显示高度（CSS px）。 */
  height: number;
  dpr: number;
}

/** 采样并绘制一帧；返回这一次真正绘制所用的姿态（供诊断）。 */
export function drawWhale(
  ctx: CanvasRenderingContext2D,
  size: DrawSize,
  action: string,
  elapsed: number,
  facing: 1 | -1,
): MotionPose | null {
  const available = whaleAtlases();
  const pose = sample(resolveActionName(action, facing), elapsed, { available });
  const bitmap = bitmapFor(pose);
  if (!bitmap) return null;
  const { width, height, dpr } = size;
  const pixelsW = Math.round(width * dpr);
  const pixelsH = Math.round(height * dpr);
  if (ctx.canvas.width !== pixelsW || ctx.canvas.height !== pixelsH) {
    ctx.canvas.width = pixelsW;
    ctx.canvas.height = pixelsH;
  }
  const k = pixelsW / width;
  /* 上游画布 600 单位见方、角色贴底；这里把单格等比缩到盒子宽度并底部对齐，
     角色永远不会画到自己盒子的外面。 */
  const side = width * k;
  const lift = ((pose.y * width) / 600) * k;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pixelsW, pixelsH);
  ctx.translate(pixelsW / 2, pixelsH + lift);
  ctx.rotate(pose.rotation);
  ctx.scale((pose.flip ? -1 : 1) * pose.scaleX, pose.scaleY);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, -side / 2, -side, side, side);
  /* 眨眼：叠一张闭眼实像，强度由采样器给的不等长节奏决定。 */
  if (pose.atlas === DEFAULT_ATLAS && pose.blink > 0.02) {
    const closed = frames[DEFAULT_ATLAS]?.[1];
    if (closed) {
      ctx.globalAlpha = Math.min(1, pose.blink);
      ctx.drawImage(closed, -side / 2, -side, side, side);
      ctx.globalAlpha = 1;
    }
  }
  return pose;
}
