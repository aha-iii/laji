import { describe, expect, it } from "vitest";

import { clipToDisplay, physicalToDipBox } from "../src/shared/snip-geometry";

describe("physicalToDipBox", () => {
  it("scales both corners", () => {
    const box = physicalToDipBox({ left: 100, top: 40, right: 300, bottom: 240 }, (x, y) => ({
      x: x / 2,
      y: y / 2,
    }));
    expect(box).toEqual({ x: 50, y: 20, w: 100, h: 100 });
  });
});

describe("clipToDisplay", () => {
  const display = { x: 1920, y: 0, w: 1920, h: 1080 };

  it("returns display-local coordinates", () => {
    const clipped = clipToDisplay({ x: 2000, y: 40, w: 400, h: 300 }, display);
    expect(clipped).toEqual({ x: 80, y: 40, w: 400, h: 300 });
  });

  it("drops a window that only barely crosses the display", () => {
    expect(clipToDisplay({ x: 1910, y: 0, w: 16, h: 16 }, display)).toBeNull();
  });
});
