import { describe, expect, it } from "vitest";

import { STUDIO_MODEL_CAPS, studioModelCaps, studioOutputs, studioRefCaps } from "../src/shared/studio-model-caps";

describe("模型能力表（界面和主进程共用）", () => {
  it("本机出图吃 4 张参考图，出片只吃 1 张（首帧）", () => {
    expect(studioRefCaps("本地 · Qwen-Image（MLX）")).toEqual({ accepts: ["image"], max: 4 });
    expect(studioRefCaps("本地 · LTX（MLX）")?.max).toBe(1);
  });

  it("拿到 provider 的真模型 id 也认得出同一条属性", () => {
    expect(studioRefCaps("Qwen-Image-2.1-MLX-Serve-4bit")?.max).toBe(4);
    expect(studioModelCaps("openai/gpt-image-1")?.outputs).toEqual(["image"]);
  });

  it("音频：目前一个模型都不支持，所以入口不该出现", () => {
    for (const caps of Object.values(STUDIO_MODEL_CAPS)) {
      expect(caps.outputs).not.toContain("audio");
    }
  });

  it("认不出来的模型按「不吃参考」处理，不会瞎摆参考位", () => {
    expect(studioRefCaps("some-future-model")).toBeNull();
    expect(studioOutputs("some-future-model", "image")).toBe(false);
    expect(studioOutputs("本地 · Qwen-Image（MLX）", "video")).toBe(false);
  });
});
