import { describe, expect, it } from "vitest";

import {
  AUTO_MODEL_ID,
  buildModelOptions,
  enrichModelOption,
  findModelOption,
  LING_PROFILE_WIRE,
  mergeModelOptions,
  modelOptionId,
  modelSpecForCreateRun,
  parseModelPreset,
  isDaemonModelLabel,
  profileModelId,
  resolveModelSelection,
  unresolvableProfileName,
} from "../src/shared/models";
import type { DaemonModelCatalog } from "../src/shared/protocol";

describe("parseModelPreset", () => {
  it("splits on the first slash only and trims", () => {
    expect(parseModelPreset(" openai_compatible/gpt-4o-mini ")).toEqual({ provider: "openai_compatible", modelId: "gpt-4o-mini" });
    expect(parseModelPreset("anthropic/claude-3-5/sonnet")).toEqual({ provider: "anthropic", modelId: "claude-3-5/sonnet" });
    expect(parseModelPreset("gpt-4o")).toEqual({ provider: "", modelId: "gpt-4o" });
  });

  it("rejects empty ids", () => {
    expect(parseModelPreset("")).toBeNull();
    expect(parseModelPreset("   ")).toBeNull();
    expect(parseModelPreset("anthropic/")).toBeNull();
  });
});

describe("buildModelOptions", () => {
  it("lists auto plus enabled user models", () => {
    const { options, defaultId } = buildModelOptions({
      provider: "",
      modelId: "",
      baseUrl: "",
      presets: [],
      userModels: [
        {
          id: "groq",
          presetId: "groq",
          modelId: "qwen/qwen3.6-27b",
          baseUrl: "https://api.groq.com/openai/v1",
          enabled: true,
          label: "Groq / qwen",
        },
        {
          id: "deepseek",
          presetId: "deepseek",
          modelId: "deepseek-chat",
          baseUrl: "https://api.deepseek.com/v1",
          enabled: false,
        },
      ],
    });
    expect(defaultId).toBe(AUTO_MODEL_ID);
    expect(options.slice(0, 2).map((o) => o.id)).toEqual(["auto", profileModelId("groq")]);
    expect(options[1]?.label).toBe("Groq / qwen");
    expect(options[1]?.pickerSource).toBe("custom");
    expect(options[1]?.vendorId).toBe("groq");
  });

  it("lists auto plus shipped built-in profiles when no user models", () => {
    const { options, defaultId } = buildModelOptions({ provider: "", modelId: "", baseUrl: "", presets: [] });
    expect(defaultId).toBe(AUTO_MODEL_ID);
    expect(options[0]?.id).toBe("auto");
    expect(options[0]?.vendorId).toBe("auto");
    expect(options.some((o) => o.id === profileModelId("deepseek") && o.pickerSource === "builtin")).toBe(true);
  });

  it("hides the bundled auto profiles and shipped rows when asked", () => {
    const { options } = buildModelOptions(
      {
        provider: "",
        modelId: "",
        baseUrl: "",
        presets: [],
        userModels: [
          {
            id: "opencode-deepseek-v4-1-flash",
            presetId: "opencode",
            modelId: "deepseek-v4.1-flash",
            baseUrl: "https://opencode.ai/zen/go/v1",
            enabled: true,
          },
          {
            id: "mine",
            presetId: "groq",
            modelId: "qwen",
            baseUrl: "https://api.groq.com/openai/v1",
            enabled: true,
          },
        ],
      },
      {
        hiddenProfiles: new Set(["opencode-deepseek-v4-1-flash", "deepseek"]),
        hideShippedBuiltins: true,
      },
    );
    expect(options.map((o) => o.id)).toEqual([AUTO_MODEL_ID, profileModelId("mine")]);
  });

  it("enrichModelOption fills missing baseUrl from settings", () => {
    const settings = {
      provider: "openai_compatible",
      modelId: "deepseek-chat",
      baseUrl: "https://api.deepseek.com/v1",
      presets: [] as string[],
    };
    const bare = {
      id: "openai_compatible/deepseek-chat",
      label: "openai_compatible/deepseek-chat",
      provider: "openai_compatible",
      modelId: "deepseek-chat",
      baseUrl: "",
    };
    expect(enrichModelOption(bare, settings).baseUrl).toBe("https://api.deepseek.com/v1");
    const legacy = { id: "gpt-4o-mini", label: "gpt-4o-mini", provider: "", modelId: "gpt-4o-mini", baseUrl: "" };
    expect(enrichModelOption(legacy, settings).baseUrl).toBe("https://api.deepseek.com/v1");
  });

  it("builds ids that round-trip through parseModelPreset", () => {
    expect(modelOptionId("anthropic", "claude")).toBe("anthropic/claude");
    expect(modelOptionId("", "claude")).toBe("claude");
    expect(modelOptionId("anthropic", "")).toBe("");
  });
});

describe("mergeModelOptions", () => {
  const settings = { provider: "", modelId: "", baseUrl: "", presets: [] as string[] };

  it("includes enabled daemon catalog profiles after auto", () => {
    const { options, defaultId } = mergeModelOptions(settings, {
      defaultProfile: "main",
      taskRouting: true,
      stageRouting: false,
      profiles: [
        { name: "main", provider: "anthropic", modelId: "claude-sonnet-4-5", supportsTools: true, supportsReasoning: false },
        { name: "cheap", provider: "openai_compatible", modelId: "deepseek-chat", supportsTools: true, supportsReasoning: false },
      ],
    });
    expect(defaultId).toBe(AUTO_MODEL_ID);
    expect(options.slice(0, 3).map((o) => o.id)).toEqual(["auto", profileModelId("cheap"), profileModelId("main")]);
    expect(options[1]?.pickerSource).toBe("builtin");
    expect(options[1]?.vendorId).toBe("deepseek");
  });

  it("skips disabled daemon profiles and dedupes user models", () => {
    const { options } = mergeModelOptions(
      {
        ...settings,
        userModels: [
          {
            id: "deepseek",
            presetId: "deepseek",
            modelId: "deepseek-chat",
            baseUrl: "https://api.deepseek.com/v1",
            enabled: true,
            label: "DeepSeek / deepseek-chat",
          },
        ],
        disabledDaemonProfiles: ["ling1_0"],
      },
      {
        defaultProfile: "deepseek",
        taskRouting: false,
        stageRouting: true,
        profiles: [
          { name: "deepseek", provider: "openai_compatible", modelId: "deepseek-chat", supportsTools: true, supportsReasoning: false },
          { name: "ling1_0", provider: "openai_compatible", modelId: "composer-2.5", supportsTools: true, supportsReasoning: false },
        ],
      },
    );
    expect(options.slice(0, 2).map((o) => o.id)).toEqual(["auto", profileModelId("deepseek")]);
    expect(options[1]?.pickerSource).toBe("custom");
    expect(options[1]?.vendorId).toBe("deepseek");
  });

  it("defaults to auto when catalog has no task routing", () => {
    const { defaultId, options } = mergeModelOptions(settings, {
      defaultProfile: "main",
      taskRouting: false,
      stageRouting: true,
      profiles: [{ name: "main", provider: "anthropic", modelId: "claude", supportsTools: true, supportsReasoning: false }],
    });
    expect(defaultId).toBe(AUTO_MODEL_ID);
    expect(options[0]?.id).toBe("auto");
  });

  it("keeps shipped built-ins listed even when the live catalog does not define them", () => {
    // `grok-4.7` is a shipped row only; the daemon never wrote it to config.toml, so picking
    // it from the composer would fail CreateRun with "unknown model profile" (guard now lives
    // in the send path, not the menu).
    const { options } = mergeModelOptions(settings, {
      defaultProfile: "deepseek",
      taskRouting: false,
      stageRouting: false,
      profiles: [
        { name: "deepseek", provider: "openai_compatible", modelId: "deepseek-chat", supportsTools: true, supportsReasoning: false },
      ],
    });
    // Shipped built-ins stay listed even when the live catalog does not define them
    // (menu parity with billing products). Picking an unconfigured one is safe: the
    // send path falls back via `unresolvableProfileName` instead of failing CreateRun.
    const ids = options.map((o) => o.id);
    expect(ids).toContain(profileModelId("deepseek"));
    expect(ids).toContain(profileModelId("grok-4.7"));
    expect(ids).toContain(profileModelId("kimi-k3"));
  });

  it("carries daemon supportsReasoning onto user models and catalog profiles", () => {
    const { options } = mergeModelOptions(
      {
        ...settings,
        userModels: [
          // Same name as a catalog profile → catalog verdict wins (desktop sync mirrors config.toml).
          {
            id: "deepseek-deepseek-chat",
            presetId: "deepseek",
            modelId: "deepseek-chat",
            baseUrl: "https://api.deepseek.com/v1",
            enabled: true,
          },
          // Explicit override beats an unknown catalog entry.
          {
            id: "custom-reasoner",
            presetId: "custom",
            modelId: "deepseek-reasoner",
            baseUrl: "",
            enabled: true,
            supportsReasoning: true,
          },
        ],
      },
      {
        defaultProfile: "deepseek-deepseek-chat",
        taskRouting: true,
        stageRouting: false,
        profiles: [
          {
            name: "deepseek-deepseek-chat",
            provider: "openai_compatible",
            modelId: "deepseek-chat",
            supportsTools: true,
            supportsReasoning: false,
          },
          {
            name: "reasoner",
            provider: "openai_compatible",
            modelId: "deepseek-reasoner",
            supportsTools: true,
            supportsReasoning: true,
          },
        ],
      },
    );
    const byId = new Map(options.map((o) => [o.id, o]));
    expect(byId.get(profileModelId("deepseek-deepseek-chat"))?.supportsReasoning).toBe(false);
    expect(byId.get(profileModelId("custom-reasoner"))?.supportsReasoning).toBe(true);
    expect(byId.get(profileModelId("reasoner"))?.supportsReasoning).toBe(true);
    // Unknown capability stays `undefined` so the UI keeps the legacy live Think placeholder.
    expect(byId.get(AUTO_MODEL_ID)?.supportsReasoning).toBeUndefined();
  });
});

describe("unresolvableProfileName", () => {
  const catalog = new Set(["deepseek", "ollama"]);

  it("accepts selections the daemon resolves without a named profile", () => {
    expect(unresolvableProfileName(AUTO_MODEL_ID, catalog)).toBeNull();
    expect(unresolvableProfileName("", catalog)).toBeNull();
    expect(unresolvableProfileName("anthropic/claude-sonnet-4-5", catalog)).toBeNull();
  });

  it("accepts a profile the catalog defines", () => {
    expect(unresolvableProfileName(profileModelId("deepseek"), catalog)).toBeNull();
  });

  it("reports a profile the catalog does not define", () => {
    expect(unresolvableProfileName(profileModelId("deepseek-deepseek-chat"), catalog)).toBe(
      "deepseek-deepseek-chat",
    );
    expect(unresolvableProfileName(profileModelId("grok-4.7"), catalog)).toBe("grok-4.7");
  });

  it("normalizes legacy profile aliases before the catalog lookup", () => {
    expect(unresolvableProfileName(profileModelId("composer"), new Set(["ling1_0"]))).toBeNull();
    expect(unresolvableProfileName(profileModelId("ling1.0"), new Set(["ling1_0"]))).toBeNull();
    expect(unresolvableProfileName(profileModelId("composer"), new Set(["composer"]))).toBe("ling1_0");
  });
});

describe("modelSpecForCreateRun", () => {
  it("maps auto and profile selections", () => {
    expect(modelSpecForCreateRun("auto", { id: "auto", label: "auto", provider: "", modelId: "", baseUrl: "" })).toEqual({
      provider: "",
      model_id: "",
      base_url: "",
      profile: "auto",
    });
    expect(
      modelSpecForCreateRun(profileModelId("cheap"), {
        id: profileModelId("cheap"),
        label: "cheap",
        provider: "",
        modelId: "",
        baseUrl: "",
      }),
    ).toEqual({ provider: "", model_id: "", base_url: "", profile: "cheap" });
    expect(
      modelSpecForCreateRun(profileModelId("composer"), {
        id: profileModelId("composer"),
        label: "composer",
        provider: "",
        modelId: "",
        baseUrl: "",
      }),
    ).toEqual({ provider: "", model_id: "", base_url: "", profile: LING_PROFILE_WIRE });
    expect(
      modelSpecForCreateRun(profileModelId("ling1.0"), {
        id: profileModelId("ling1.0"),
        label: "ling1.0",
        provider: "",
        modelId: "",
        baseUrl: "",
      }),
    ).toEqual({ provider: "", model_id: "", base_url: "", profile: LING_PROFILE_WIRE });
  });

  it("carries request-level reasoning budget only when positive", () => {
    const opt = { id: "auto", label: "auto", provider: "", modelId: "", baseUrl: "" };
    // 0 / undefined = follow global `[model].reasoning_budget_tokens` (field omitted on the wire).
    expect(modelSpecForCreateRun("auto", opt)).toEqual({ provider: "", model_id: "", base_url: "", profile: "auto" });
    expect(modelSpecForCreateRun("auto", opt, 0)).toEqual({ provider: "", model_id: "", base_url: "", profile: "auto" });
    expect(modelSpecForCreateRun("auto", opt, 4096)).toEqual({
      provider: "",
      model_id: "",
      base_url: "",
      profile: "auto",
      reasoning_budget_tokens: 4096,
    });
    // Non-integer budgets are rounded; direct provider/model_id selection carries it too.
    expect(modelSpecForCreateRun("auto", opt, 2048.6)?.reasoning_budget_tokens).toBe(2049);
    expect(
      modelSpecForCreateRun("vendor/model", { id: "vendor/model", label: "m", provider: "vendor", modelId: "model", baseUrl: "" }, 16384),
    ).toEqual({
      provider: "vendor",
      model_id: "model",
      base_url: "",
      profile: "",
      reasoning_budget_tokens: 16384,
    });
  });

  it("carries request-level context window only when positive", () => {
    const opt = { id: "auto", label: "auto", provider: "", modelId: "", baseUrl: "" };
    expect(modelSpecForCreateRun("auto", opt)).toEqual({ provider: "", model_id: "", base_url: "", profile: "auto" });
    expect(modelSpecForCreateRun("auto", opt, undefined, 0)).toEqual({ provider: "", model_id: "", base_url: "", profile: "auto" });
    // Both overrides ride along on the same spec.
    expect(modelSpecForCreateRun("auto", opt, 1024, 65536)).toEqual({
      provider: "",
      model_id: "",
      base_url: "",
      profile: "auto",
      reasoning_budget_tokens: 1024,
      max_context_tokens: 65536,
    });
    // Non-integer windows are rounded.
    expect(modelSpecForCreateRun("auto", opt, undefined, 131072.4)?.max_context_tokens).toBe(131072);
  });
});

describe("resolveModelSelection", () => {
  const settings = { provider: "", modelId: "", baseUrl: "", presets: [] as string[] };
  const catalog: DaemonModelCatalog = {
    defaultProfile: "",
    taskRouting: false,
    stageRouting: false,
    profiles: [
      {
        name: "ds-flash",
        provider: "openai_compatible",
        modelId: "deepseek-v4.1-flash",
        supportsTools: true,
        supportsReasoning: false,
      },
    ],
  };

  it("keeps a real picker id untouched", () => {
    const { options, defaultId } = mergeModelOptions(settings, catalog);
    expect(resolveModelSelection(options, "profile:ds-flash", defaultId)).toEqual({ id: "profile:ds-flash", match: "exact" });
    expect(resolveModelSelection(options, AUTO_MODEL_ID, defaultId)).toEqual({ id: AUTO_MODEL_ID, match: "exact" });
  });

  it("relabels a daemon provider/model_id history label instead of dropping to auto", () => {
    const { options, defaultId } = mergeModelOptions(settings, catalog);
    expect(resolveModelSelection(options, "openai_compatible/deepseek-v4.1-flash", defaultId)).toEqual({
      id: profileModelId("ds-flash"),
      match: "daemon-label",
    });
  });

  it("matches provider-less user models by model id", () => {
    const { options, defaultId } = mergeModelOptions(
      {
        ...settings,
        userModels: [
          {
            id: "lucongming-ds",
            presetId: "custom",
            modelId: "deepseek-v4.1-flash",
            baseUrl: "https://proxy/v1",
            enabled: true,
            label: "opencode-deepseek-v4-1-flash",
          },
        ],
      },
      null,
    );
    expect(resolveModelSelection(options, "openai_compatible/deepseek-v4.1-flash", defaultId)).toEqual({
      id: profileModelId("lucongming-ds"),
      match: "daemon-label",
    });
  });

  it("keeps the fallback for unknown ids and ambiguous model ids", () => {
    const { options, defaultId } = mergeModelOptions(
      {
        ...settings,
        userModels: [
          { id: "a", presetId: "custom", modelId: "same-model", baseUrl: "", enabled: true },
          { id: "b", presetId: "custom", modelId: "same-model", baseUrl: "", enabled: true },
        ],
      },
      null,
    );
    expect(resolveModelSelection(options, "openai_compatible/ghost", defaultId).match).toBe("fallback");
    expect(resolveModelSelection(options, "vendor/same-model", defaultId).match).toBe("fallback");
    expect(resolveModelSelection(options, null, defaultId)).toEqual({ id: defaultId, match: "fallback" });
  });

  it("relabels with pet-managed profiles stripped from the picker", () => {
    // Real-world shape: pet-* profiles share `deepseek-v4.1-flash` but never reach the picker,
    // so the labeled user model is the only candidate left.
    const { options, defaultId } = mergeModelOptions(
      {
        ...settings,
        userModels: [
          {
            id: "opencode-deepseek-v4-1-flash",
            presetId: "opencode",
            modelId: "deepseek-v4.1-flash",
            baseUrl: "https://opencode.ai/zen/go/v1",
            enabled: true,
            label: "lucongming-ds",
          },
        ],
      },
      {
        ...catalog,
        profiles: [
          { name: "pet-opencode", provider: "openai_compatible", modelId: "deepseek-v4.1-flash", supportsTools: true, supportsReasoning: false },
          { name: "pet-opencode-2", provider: "openai_compatible", modelId: "deepseek-v4.1-flash", supportsTools: true, supportsReasoning: false },
        ],
      },
    );
    expect(resolveModelSelection(options, "openai_compatible/deepseek-v4.1-flash", defaultId)).toEqual({
      id: profileModelId("opencode-deepseek-v4-1-flash"),
      match: "daemon-label",
    });
  });

  it("flags daemon labels so history fallbacks stay quiet", () => {
    expect(isDaemonModelLabel("openai_compatible/deepseek-v4.1-flash")).toBe(true);
    expect(isDaemonModelLabel("gpt-4o-mini")).toBe(true);
    expect(isDaemonModelLabel(AUTO_MODEL_ID)).toBe(false);
    expect(isDaemonModelLabel("")).toBe(false);
    expect(isDaemonModelLabel(profileModelId("ds-flash"))).toBe(false);
  });
});
