import { describe, expect, it } from "vitest";

import { nextBackgroundInRotation } from "../src/shared/settings";

// 轮播顺序是纯函数，直接测，不用等 5 分钟定时器。
describe("nextBackgroundInRotation", () => {
  const pack = { packBackgrounds: ["a.png", "b.png"], defaultBackground: "a.png" };

  it("包背景 + 上传壁纸拼成一个序列，走到末尾绕回头部", () => {
    const base = { ...pack, wallpapers: ["u1.png"], currentWallpaper: "" };
    expect(nextBackgroundInRotation({ ...base, chosen: "a.png" })).toEqual({ kind: "pack", file: "b.png" });
    expect(nextBackgroundInRotation({ ...base, chosen: "b.png" })).toEqual({ kind: "user", file: "u1.png" });
    expect(nextBackgroundInRotation({ ...base, chosen: undefined, currentWallpaper: "u1.png" })).toEqual({ kind: "pack", file: "a.png" });
  });

  it("未选背景时从缺省背景往后走，不会停在原地", () => {
    expect(
      nextBackgroundInRotation({ ...pack, chosen: undefined, wallpapers: [], currentWallpaper: "" }),
    ).toEqual({ kind: "pack", file: "b.png" });
  });

  it("只有包背景时也会轮（这是之前漏掉的那条路）", () => {
    expect(
      nextBackgroundInRotation({ ...pack, chosen: "a.png", wallpapers: [], currentWallpaper: "" }),
    ).toEqual({ kind: "pack", file: "b.png" });
  });

  it("显式「无背景」不轮", () => {
    expect(
      nextBackgroundInRotation({ ...pack, chosen: "", wallpapers: ["u1.png"], currentWallpaper: "" }),
    ).toBeNull();
  });

  it("序列不足两张不动", () => {
    expect(
      nextBackgroundInRotation({
        packBackgrounds: ["only.png"],
        defaultBackground: "only.png",
        chosen: "only.png",
        wallpapers: [],
        currentWallpaper: "",
      }),
    ).toBeNull();
  });

  it("当前壁纸已不在库里（被删）时从序列头开始", () => {
    expect(
      nextBackgroundInRotation({ ...pack, chosen: "a.png", wallpapers: ["u1.png"], currentWallpaper: "gone.png" }),
    ).toEqual({ kind: "pack", file: "a.png" });
  });
});
