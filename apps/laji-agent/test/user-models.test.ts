import { describe, expect, it } from "vitest";

import { providerPreset } from "../src/shared/providers";
import { normalizeSettings } from "../src/shared/settings";
import {
  defaultUserModels,
  legacyModelKeyIds,
  mergeBundledModels,
  migrateLegacyDeepseekEntry,
  migrateLegacyModels,
  newUserModelFromPreset,
  newUserModelsForPreset,
  profileIdFromId,
} from "../src/shared/user-models";

/** `[[model.profiles]].name` must match `[A-Za-z0-9_-]+` (crates/laji-core/src/config.rs). */
const PROFILE_NAME_RE = /^[A-Za-z0-9_-]+$/;

/** The shipped default model set (OpenCode Go only). */
const DEFAULT_IDS = ["opencode-go-deepseek-v4-1-flash", "opencode-go-glm-5-3-flash"];

describe("legacy deepseek migration", () => {
  it("renames the retired deepseek-chat entry to deepseek-flash", () => {
    const out = migrateLegacyDeepseekEntry([
      { id: "deepseek-deepseek-chat", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe("deepseek-flash");
    expect(out[0]?.modelId).toBe("deepseek-flash");
    expect(PROFILE_NAME_RE.test(out[0]?.id ?? "")).toBe(true);
  });

  it("leaves non-legacy entries untouched", () => {
    const entries = [
      { id: "deepseek-flash", presetId: "deepseek" as const, modelId: "deepseek-flash", baseUrl: "", enabled: true },
      { id: "ollama", presetId: "ollama" as const, modelId: "qwen2.5-coder:7b", baseUrl: "", enabled: true },
    ];
    expect(migrateLegacyDeepseekEntry(entries)).toEqual(entries);
  });

  it("normalizes via normalizeSettings (settings.json load path)", () => {
    const s = normalizeSettings({
      models: [
        { id: "deepseek-deepseek-chat", presetId: "deepseek", modelId: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", enabled: true },
      ],
    });
    expect(s.models[0]?.id).toBe("deepseek-flash");
    expect(s.models[0]?.modelId).toBe("deepseek-flash");
  });

  it("maps the flash profile to the legacy key ids", () => {
    expect(legacyModelKeyIds("deepseek-flash")).toEqual(["deepseek-deepseek-chat", "deepseek"]);
    expect(legacyModelKeyIds("ollama")).toEqual([]);
  });
});

describe("user-model profile ids", () => {
  it("drops dots from ids derived from a model id", () => {
    const entry = newUserModelFromPreset("groq");
    expect(entry.modelId).toBe(providerPreset("groq").defaultModelId);
    expect(entry.id).toBe("groq-llama-3-1-8b-instant");
    expect(PROFILE_NAME_RE.test(entry.id)).toBe(true);
  });

  it("repairs a persisted id the daemon would reject", () => {
    const s = normalizeSettings({
      models: [
        {
          id: "groq-qwen-qwen3.6-27b",
          presetId: "groq",
          modelId: "qwen/qwen3.6-27b",
          baseUrl: "https://api.groq.com/openai/v1",
          enabled: true,
        },
      ],
    });
    expect(s.models).toHaveLength(1);
    expect(s.models[0]?.id).toBe("groq-qwen-qwen3-6-27b");
    expect(PROFILE_NAME_RE.test(s.models[0]?.id ?? "")).toBe(true);
  });

  it("keeps already-valid ids untouched", () => {
    expect(profileIdFromId("groq-qwen-qwen3-6-27b", "groq", "qwen/qwen3.6-27b")).toBe("groq-qwen-qwen3-6-27b");
    expect(profileIdFromId("deepseek", "deepseek", "deepseek-chat")).toBe("deepseek");
  });

  it("sanitizes ids rebuilt from legacy presets", () => {
    const entries = migrateLegacyModels("openai_compatible", "", "https://api.groq.com/openai/v1", [
      "groq/qwen/qwen3.6-27b",
    ]);
    expect(entries.map((e) => e.id)).toContain("custom-qwen-qwen3-6-27b");
    for (const e of entries) expect(PROFILE_NAME_RE.test(e.id)).toBe(true);
  });
});

describe("mergeBundledModels", () => {
  it("adds every bundled model on a fresh install", () => {
    expect(mergeBundledModels([], defaultUserModels()).map((m) => m.id)).toEqual(
      DEFAULT_IDS,
    );
  });

  it("keeps the target's own entry when a bundled model shares its id", () => {
    const current = [
      {
        id: DEFAULT_IDS[0]!,
        presetId: "opencode-go" as const,
        modelId: "some-other-flash",
        baseUrl: "https://my-gateway.example/v1",
        enabled: false,
      },
    ];
    const merged = mergeBundledModels(current, defaultUserModels());
    const shared = merged.find((m) => m.id === DEFAULT_IDS[0]!);
    expect(shared?.modelId).toBe("some-other-flash");
    expect(shared?.baseUrl).toBe("https://my-gateway.example/v1");
    expect(shared?.enabled).toBe(false);
    expect(merged.map((m) => m.id)).toEqual(DEFAULT_IDS);
  });

  it("preserves the target's order and appends bundled-only ids", () => {
    const current = [
      {
        id: "ollama",
        presetId: "ollama" as const,
        modelId: "qwen3:8b",
        baseUrl: "http://127.0.0.1:11434/v1",
        enabled: true,
      },
    ];
    expect(mergeBundledModels(current, defaultUserModels()).map((m) => m.id)).toEqual([
      "ollama",
      ...DEFAULT_IDS,
    ]);
  });
});

// 「添加模型服务商」一次写入该服务商的全部模型，完成态的「共 N 个模型可用」就是这批条数。
describe("add-provider wizard entries", () => {
  it("creates one profile per suggested model of the preset", () => {
    const entries = newUserModelsForPreset("deepseek");
    expect(entries.map((e) => e.modelId)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(entries.map((e) => e.presetId)).toEqual(["deepseek", "deepseek"]);
    expect(entries.every((e) => e.enabled)).toBe(true);
    expect(entries.every((e) => /^[A-Za-z0-9_-]+$/.test(e.id))).toBe(true);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it("skips models the user already has", () => {
    const entries = newUserModelsForPreset("deepseek", {
      existing: [
        { id: "deepseek-flash", presetId: "deepseek", modelId: "deepseek-flash", baseUrl: "https://api.deepseek.com/v1", enabled: true },
      ],
    });
    expect(entries.map((e) => e.modelId)).toEqual(["deepseek-v4-pro"]);
  });

  it("custom takes the typed model id and base url", () => {
    const entries = newUserModelsForPreset("custom", {
      modelId: "my-model",
      baseUrl: "https://gateway.example/v1",
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.modelId).toBe("my-model");
    expect(entries[0]?.baseUrl).toBe("https://gateway.example/v1");
    expect(newUserModelsForPreset("custom")).toEqual([]);
  });

  it("a typed base url overrides the preset endpoint", () => {
    const entries = newUserModelsForPreset("openai", { baseUrl: "https://proxy.example/v1" });
    expect(entries).toHaveLength(providerPreset("openai").suggestedModelIds.length);
    expect(entries.every((e) => e.baseUrl === "https://proxy.example/v1")).toBe(true);
  });
});
