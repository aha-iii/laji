// 预览大图时最痛的是「字太小，看不清」：滚轮放大是这里唯一的交互，
// 而锚点算式写错一步，图就会一边放大一边往角落跑。
// 这几条钉住倍率钳制、指针锚点不动、以及「回到 1× 不带偏移」。
import { describe, expect, it } from "vitest";

import {
  MAX_ZOOM,
  MIN_ZOOM,
  RESET_VIEW,
  clampImageView,
  clampZoom,
  zoomByFactor,
  zoomToView,
} from "@laji/ui/image-zoom";

const STAGE = { width: 800, height: 600 };

describe("image zoom", () => {
  it("倍率夹在 1× 与上限之间", () => {
    expect(clampZoom(0.2)).toBe(MIN_ZOOM);
    expect(clampZoom(3)).toBe(3);
    expect(clampZoom(99)).toBe(MAX_ZOOM);
  });

  it("指针下的那一点放大后还在原处", () => {
    const point = { x: 120, y: -80 };
    const view = zoomByFactor(RESET_VIEW, 2, point, STAGE);
    // 屏幕位置 = 偏移 + 倍率 × 图内偏移；解出来应当等于指针位置。
    const imageLocal = { x: (point.x - RESET_VIEW.x) / RESET_VIEW.z, y: (point.y - RESET_VIEW.y) / RESET_VIEW.z };
    expect(view.z).toBe(2);
    expect(view.x + view.z * imageLocal.x).toBeCloseTo(point.x, 5);
    expect(view.y + view.z * imageLocal.y).toBeCloseTo(point.y, 5);
  });

  it("缩回 1× 时偏移归零，图不会黏在角落", () => {
    const zoomed = zoomToView(RESET_VIEW, 3, { x: 200, y: 100 }, STAGE);
    const back = zoomByFactor(zoomed, 1 / 3, { x: 0, y: 0 }, STAGE);
    expect(back).toEqual(RESET_VIEW);
  });

  it("倍率到顶就原样返回，不白算一遍", () => {
    const view = { z: MAX_ZOOM, x: 0, y: 0 };
    expect(zoomByFactor(view, 2, { x: 10, y: 10 }, STAGE)).toBe(view);
  });

  it("平移被舞台边界挡住，拖不出可视区", () => {
    const view = clampImageView({ z: 2, x: 5000, y: -5000 }, STAGE);
    expect(view.x).toBe(STAGE.width / 2);
    expect(view.y).toBe(-STAGE.height / 2);
  });

  it("图比舞台小时没有可拖的余量", () => {
    const box = { width: 800, height: 600, imageWidth: 400, imageHeight: 300 };
    // 2× 后恰好铺满舞台：还是不能拖，拖了就露黑边。
    expect(clampImageView({ z: 2, x: 120, y: -90 }, box)).toEqual({ z: 2, x: 0, y: 0 });
    // 3× 后比舞台大出 400×300，可拖一半。
    expect(clampImageView({ z: 3, x: 9999, y: -9999 }, box)).toEqual({ z: 3, x: 200, y: -150 });
  });

  it("拿不到舞台尺寸时只锤倍率，不丢偏移", () => {
    expect(clampImageView({ z: 0.5, x: 30, y: 40 }, null)).toEqual(RESET_VIEW);
    expect(clampImageView({ z: 2, x: 30, y: 40 }, null)).toEqual({ z: 2, x: 30, y: 40 });
  });
});
