import { describe, expect, it } from "vitest";
import { newUserModelFromPreset } from "../src/shared/user-models";
import { catalogModelForProfile, withCatalogModels } from "../src/renderer/catalog-models";

describe("withCatalogModels", () => {
  it("把已添加厂商的目录模型全部列出，并带上厂商名", () => {
    const entries = [newUserModelFromPreset("openrouter", "anthropic/claude-fable-5")];
    const out = withCatalogModels([], entries);
    expect(out.length).toBeGreaterThan(100);
    expect(out.every((o) => o.vendorLabel === "OpenRouter")).toBe(true);
    expect(out.every((o) => o.id.startsWith("profile:"))).toBe(true);
  });

  it("已经物化成 profile 的模型不重复出现", () => {
    const entry = newUserModelFromPreset("openrouter", "anthropic/claude-fable-5");
    const out = withCatalogModels([], [entry]);
    expect(out.some((o) => o.modelId === "anthropic/claude-fable-5")).toBe(false);
  });

  it("没有添加过厂商时不补任何选项", () => {
    expect(withCatalogModels([], [])).toEqual([]);
  });

  it("自定义网关不参与补齐：一条 entry 就是一个网关", () => {
    expect(withCatalogModels([], [newUserModelFromPreset("custom", "my-model")])).toEqual([]);
  });
});

describe("catalogModelForProfile", () => {
  it("按 profile id 反查得到厂商与模型 id", () => {
    const entry = newUserModelFromPreset("openrouter", "anthropic/claude-fable-5");
    expect(catalogModelForProfile(entry.id)).toEqual({
      presetId: "openrouter",
      modelId: "anthropic/claude-fable-5",
      name: expect.any(String),
    });
  });

  it("认不出的 id 返回 null", () => {
    expect(catalogModelForProfile("no-such-profile")).toBeNull();
  });
});
