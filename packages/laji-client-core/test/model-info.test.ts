import { describe, expect, it } from "vitest";

import { modelInfoFor } from "../src/shared/model-info";
import { mergeModelOptions } from "../src/shared/models";

describe("model picker info table", () => {
  it("resolves by profile name", () => {
    expect(modelInfoFor({ profileName: "gpt-4.1" })?.rate).toBe("0.90");
    expect(modelInfoFor({ profileName: "deepseek" })?.contextWindow).toBe("128K");
  });

  it("resolves by model id, preferring the most specific key", () => {
    expect(modelInfoFor({ modelId: "glm-5.3" })?.rate).toBe("0.65");
    // Longest-prefix match covers dated model ids (same contract as prices.toml).
    const dated = modelInfoFor({ modelId: "claude-sonnet-4-5-20250929" });
    expect(dated?.rate).toBe("1.20");
    expect(dated?.price).toEqual({ input: 3, output: 15 });
  });

  it("carries promo kinds instead of copy (i18n owns the label)", () => {
    expect(modelInfoFor({ modelId: "kimi-k3" })?.prompt?.kind).toBe("free");
  });

  it("modelId wins over profileName when both are known", () => {
    expect(modelInfoFor({ profileName: "deepseek", modelId: "gpt-4.1" })?.rate).toBe("0.90");
  });

  it("returns null for unknown models instead of inventing numbers", () => {
    expect(modelInfoFor({ modelId: "some-local-model" })).toBeNull();
    expect(modelInfoFor({})).toBeNull();
    expect(modelInfoFor({ modelId: "   " })).toBeNull();
  });
});

describe("mergeModelOptions attaches picker info", () => {
  const settings = {
    provider: "",
    modelId: "",
    baseUrl: "",
    presets: [],
    userModels: [
      {
        id: "lucongming-gpt",
        presetId: "openai" as const,
        modelId: "gpt-4.1",
        baseUrl: "",
        enabled: true,
      },
      {
        id: "local-llama",
        presetId: "ollama" as const,
        modelId: "llama3.2",
        baseUrl: "",
        enabled: true,
      },
    ],
  };

  it("fills info for a custom model pointing at a known model id", () => {
    const { options } = mergeModelOptions(settings, null);
    const gpt = options.find((o) => o.id === "profile:lucongming-gpt");
    expect(gpt?.info?.rate).toBe("0.90");
    expect(gpt?.info?.desc).toContain("1M");
  });

  it("leaves unknown models without info (name-only row)", () => {
    const { options } = mergeModelOptions(settings, null);
    const local = options.find((o) => o.id === "profile:local-llama");
    expect(local?.info).toBeUndefined();
  });

  it("fills info for catalog profiles", () => {
    const { options } = mergeModelOptions(settings, {
      defaultProfile: "deepseek",
      taskRouting: false,
      stageRouting: false,
      profiles: [
        { name: "deepseek", provider: "openai_compatible", modelId: "deepseek-flash", supportsTools: true, supportsReasoning: true },
        { name: "kimi-k3", provider: "openai_compatible", modelId: "kimi-k3", supportsTools: true, supportsReasoning: false },
      ],
    });
    const deepseek = options.find((o) => o.id === "profile:deepseek");
    expect(deepseek?.info?.rate).toBe("1.00");
    const kimi = options.find((o) => o.id === "profile:kimi-k3");
    expect(kimi?.info?.prompt?.kind).toBe("free");
  });
});
