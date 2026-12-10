/** 图片预览的缩放状态：`z` 是倍率，`x`/`y` 是相对舞台中心的平移（像素）。
 *  抽在这里是为了单独测——指针锚点那一套算式最容易写错，错在哪得能一眼指出来。 */
export interface ImageView {
  z: number;
  x: number;
  y: number;
}

/** 1× 是「刚好装进去」，上限给到 8×：截屏里的小字放大到这儿都看得清。 */
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;

export const RESET_VIEW: ImageView = { z: MIN_ZOOM, x: 0, y: 0 };

/** 舞台尺寸；只要宽高，好让纯函数不依赖 DOM。`imageWidth`/`imageHeight` 是图在 1× 时的
 *  实际显示尺寸：图比舞台小时本来就没有可拖的余量，不能按舞台算出一个假的边界。 */
export interface StageSize {
  width: number;
  height: number;
  imageWidth?: number;
  imageHeight?: number;
}

export function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/** 平移不能把图拖出舞台：可拖量是「放大后比舞台大出来的那一半」——图比舞台小时就是 0。
 *  回到 1× 时偏移直接归零——否则图会黏在角落。 */
export function clampImageView(view: ImageView, stage: StageSize | null): ImageView {
  const z = clampZoom(view.z);
  if (z <= MIN_ZOOM + 0.001) return RESET_VIEW;
  if (!stage) return { z, x: view.x, y: view.y };
  const imgW = stage.imageWidth ?? stage.width;
  const imgH = stage.imageHeight ?? stage.height;
  // 尺寸还没量出来：先不锤，否则锤成 0 会把锚点丢掉。
  if (imgW <= 0 || imgH <= 0) return { z, x: view.x, y: view.y };
  const maxX = Math.max(0, (imgW * z - stage.width) / 2);
  const maxY = Math.max(0, (imgH * z - stage.height) / 2);
  return {
    z,
    // `|| 0` 把 clamp 出来的 -0 归一成 0：它跟 0 相等，但写进 style 里会看着像出错。
    x: Math.min(maxX, Math.max(-maxX, view.x)) || 0,
    y: Math.min(maxY, Math.max(-maxY, view.y)) || 0,
  };
}

/** 缩放到指定的倍率，并让 `point`（相对舞台中心的像素偏移）原地不动。
 *  指针下的那一点不动，人才知道自己在放大哪一块。 */
export function zoomToView(
  view: ImageView,
  z: number,
  point: { x: number; y: number },
  stage: StageSize | null,
): ImageView {
  const nextZ = clampZoom(z);
  if (nextZ === view.z) return view;
  const k = nextZ / view.z;
  return clampImageView(
    { z: nextZ, x: point.x - (point.x - view.x) * k, y: point.y - (point.y - view.y) * k },
    stage,
  );
}

/** 按比例缩放：滚轮每格乘一个指数因子，快慢在不同倍率下手感一致。 */
export function zoomByFactor(
  view: ImageView,
  factor: number,
  point: { x: number; y: number },
  stage: StageSize | null,
): ImageView {
  return zoomToView(view, view.z * factor, point, stage);
}
