// Model provider presets for the first-run wizard and the settings page. A preset
// maps onto the two wire values the daemon understands (`ModelSpec.provider` =
// `openai_compatible` | `anthropic`, plus `base_url`); DeepSeek / Qwen / Ollama
// are OpenAI-compatible endpoints with a fixed base URL.
// The models endpoint is what the connection test calls (see main/model-probe.ts).

import { CATALOG_VENDORS } from "./provider-catalog";

export type WireProvider = "openai_compatible" | "anthropic";

/**
 * 厂商预设 id：目录里的 41 家厂商 id，外加清单之外仍要解析的历史 id
 * （gemini / qwen / ollama / custom）。历史配置里的 id 必须继续可解析，
 * 否则旧 settings.json 的 presetId 会落到 custom，端点与协议一起丢掉。
 */
export type ProviderPresetId = string;

export interface ProviderPreset {
  id: ProviderPresetId;
  /** Display name; not translated (brand names). */
  label: string;
  provider: WireProvider;
  /** Sent as `base_url`; empty = the daemon's built-in default for `provider`. */
  baseUrl: string;
  /** Model suggested when the field is empty. */
  defaultModelId: string;
  /** Add-model combobox suggestions (user can still type any id). */
  suggestedModelIds: readonly string[];
  /** Provider model list docs; optional link under Model ID. */
  docsUrl?: string;
  /** When true, synced `config.toml` profiles get `supports_vision = true`. */
  defaultSupportsVision?: boolean;
  /** When true, synced `config.toml` profiles get `supports_reasoning = true`. */
  defaultSupportsReasoning?: boolean;
  /** Ollama serves without credentials; everything else refuses unauthenticated calls. */
  requiresApiKey: boolean;
  /** Where to obtain a key; shown as a link. Empty for local providers. */
  keyUrl: string;
  /** 目录厂商的对话模型总数（选择器可选项）；历史预设为 undefined。 */
  catalogModelCount?: number;
  /** 目录里的鉴权方式说明（环境变量名 / OAuth），填写 Key 时的提示。 */
  authHint?: string;
}

/** 清单之外的预设：旧 id 兼容 + 本地推理 + 自定义网关。 */
const LEGACY_PRESETS: readonly ProviderPreset[] = [
  {
    id: "groq",
    label: "Groq (free tier)",
    provider: "openai_compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModelId: "qwen/qwen3.6-27b",
    suggestedModelIds: ["qwen/qwen3.6-27b", "llama-3.3-70b-versatile", "mixtral-8x7b-32768"],
    requiresApiKey: true,
    keyUrl: "https://console.groq.com/keys",
  },
  {
    id: "gemini",
    label: "Google Gemini (free tier)",
    provider: "openai_compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModelId: "gemini-2.0-flash",
    suggestedModelIds: ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-pro"],
    defaultSupportsVision: true,
    requiresApiKey: true,
    keyUrl: "https://aistudio.google.com/apikey",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai_compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModelId: "deepseek-flash",
    // `GET /v1/models` returns exactly these two. `deepseek-chat` / `deepseek-reasoner` are
    // legacy aliases pinned to v4-flash's non-thinking / thinking mode and are retired, so
    // suggesting them here only sends users to a model that cannot answer.
    suggestedModelIds: ["deepseek-flash", "deepseek-v4-pro"],
    docsUrl: "https://api-docs.deepseek.com/",
    defaultSupportsVision: true,
    defaultSupportsReasoning: true,
    requiresApiKey: true,
    keyUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "openai",
    label: "OpenAI / OpenAI-compatible",
    provider: "openai_compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModelId: "gpt-4o-mini",
    suggestedModelIds: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"],
    defaultSupportsVision: true,
    requiresApiKey: true,
    keyUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    defaultModelId: "claude-sonnet-4-5",
    suggestedModelIds: ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-5"],
    defaultSupportsVision: true,
    requiresApiKey: true,
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "qwen",
    label: "Qwen (DashScope)",
    provider: "openai_compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModelId: "qwen-plus",
    suggestedModelIds: ["qwen-plus", "qwen-turbo", "qwen-max"],
    requiresApiKey: true,
    keyUrl: "https://bailian.console.aliyun.com/?apiKey=1",
  },
  {
    id: "opencode",
    label: "OpenCode Go (subscription)",
    provider: "openai_compatible",
    baseUrl: "https://opencode.ai/zen/go/v1",
    defaultModelId: "deepseek-v4.1-flash",
    // Model ids verified against the public `GET /v1/models` listing (28 models, 2026-11).
    // The endpoint requires an `x-opencode-session` header on chat calls — see model-config-sync.
    suggestedModelIds: [
      "deepseek-v4.1-flash",
      "deepseek-v4-pro",
      "kimi-k3.1-pro",
      "kimi-k2.7-code",
      "glm-5.3-flash",
      "qwen3.7-plus",
      "claude-haiku-5-5",
      "gemini-4-argon",
      "grok-4.7",
      "gpt-6-luna",
    ],
    docsUrl: "https://opencode.ai/docs/go/",
    // Every Go model advertises `capabilities.reasoning.supported` on the models listing.
    defaultSupportsReasoning: true,
    requiresApiKey: true,
    keyUrl: "https://opencode.ai/auth",
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    provider: "openai_compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModelId: "qwen2.5-coder:7b",
    suggestedModelIds: ["qwen2.5-coder:7b", "deepseek-r1:7b", "llama3.2:latest"],
    requiresApiKey: false,
    keyUrl: "",
  },
  {
    id: "custom",
    label: "Custom OpenAI-compatible gateway",
    provider: "openai_compatible",
    baseUrl: "",
    defaultModelId: "",
    suggestedModelIds: [],
    requiresApiKey: true,
    keyUrl: "",
  },
];

/** 常见厂商的取 Key 入口；清单不含该信息，没有的一律留空。 */
const KEY_URLS: Readonly<Record<string, string>> = {
  openai: "https://platform.openai.com/api-keys",
  anthropic: "https://console.anthropic.com/settings/keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  groq: "https://console.groq.com/keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/keys",
  mistral: "https://console.mistral.ai/api-keys",
  xai: "https://console.x.ai",
  moonshotai: "https://platform.moonshot.ai/console/api-keys",
  "moonshotai-cn": "https://platform.moonshot.cn/console/api-keys",
  zai: "https://z.ai/manage-apikey/apikey-list",
  together: "https://api.together.ai/settings/api-keys",
  fireworks: "https://fireworks.ai/account/api-keys",
  cerebras: "https://cloud.cerebras.ai",
  minimax: "https://platform.minimax.io/user-center/basic-information/interface-key",
  "opencode-go": "https://opencode.ai/auth",
};

/**
 * 目录里没有的逐厂商能力标记，沿用旧 preset 已验证的结论。
 * 清单只给「是否推理」，且 main 侧不能引 160KB 的模型表，所以 vision / reasoning 默认值
 * 留在这张小表里：没有证据的厂商不加，宁可不标也不能给纯文本模型声明 vision。
 */
const PRESET_FEATURES: Readonly<Record<string, { vision?: boolean; reasoning?: boolean }>> = {
  deepseek: { vision: true, reasoning: true },
  openai: { vision: true },
  anthropic: { vision: true },
  google: { vision: true },
  opencode: { reasoning: true },
  "opencode-go": { reasoning: true },
};

/** 清单里的 41 家厂商，顺序与清单一致（按对话模型数降序）。 */
export const CATALOG_PRESETS: readonly ProviderPreset[] = CATALOG_VENDORS.map((v) => {
  const features = PRESET_FEATURES[v.id];
  return {
    id: v.id,
    label: v.label,
    provider: v.wire,
    // 区域化 / 账号网关厂商在清单里没有固定端点，留给用户在添加时填写。
    baseUrl: v.endpoint,
    defaultModelId: v.defaultModelId,
    suggestedModelIds: v.recommended,
    requiresApiKey: true,
    keyUrl: KEY_URLS[v.id] ?? "",
    catalogModelCount: v.chatCount,
    authHint: v.auth,
    ...(features?.vision ? { defaultSupportsVision: true } : {}),
    ...(features?.reasoning ? { defaultSupportsReasoning: true } : {}),
  };
});

/**
 * 完整预设表 = 目录 41 家 + 清单外的历史预设。
 *
 * 与目录同 id 的历史预设（openai / anthropic / deepseek / groq / opencode）被目录版取代：
 * 模型清单以目录为准，旧的手写 suggestions 不再出现。旧配置不受影响 —— 端点与模型 id 都在
 * 用户自己的 UserModelEntry 上，presetId 只决定协议与默认值。
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  ...CATALOG_PRESETS,
  ...LEGACY_PRESETS.filter((p) => !CATALOG_PRESETS.some((c) => c.id === p.id)),
];

export function providerPreset(id: ProviderPresetId): ProviderPreset {
  return (
    PROVIDER_PRESETS.find((p) => p.id === id) ??
    PROVIDER_PRESETS.find((p) => p.id === "custom")!
  );
}

/**
 * Model ids that stream a protocol-level reasoning channel (`reasoning_content`). DeepSeek V4
 * enables thinking by default, so a preset-level default is not enough to describe them.
 */
const REASONING_CAPABLE_MODEL_IDS: readonly string[] = [
  "deepseek-flash",
  "deepseek-v4-pro",
  "deepseek-v4-flash",
  "deepseek-reasoner",
];

/** Legacy aliases pinned to the vendor's *non-thinking* mode: no `reasoning_content`, ever. */
const NON_REASONING_MODEL_IDS: readonly string[] = ["deepseek-chat"];

/**
 * OpenCode Go model ids that accept image input, from the endpoint's `modalities.input`
 * (the other 6 of the 31 chat models are text-only, so a preset-level default would 400).
 * `supports_vision` gates screenshot / image blocks; claiming it on a text-only model
 * makes the first image request fail the whole run.
 */
const VISION_CAPABLE_MODEL_IDS: readonly string[] = [
  "deepseek-v4.1-flash",
  "grok-4.7",
  "muse-spark-1.2-contributor",
  "muse-spark-1.3-contributor",
  "glm-5.3-flash",
  "gpt-5.6-luna",
  "gpt-6-luna",
  "claude-haiku-5-5",
  "kimi-k2.7-code",
  "kimi-k3",
  "kimi-k3.1-pro",
  "mimo-v2.6-flash",
  "mimo-v2.6-pro",
  "minimax-m3",
  "minimax-m3.1-flash",
  "step-5-preview",
  "qwen3.7-plus",
  "qwen3.8-flash",
  "qwen3.8-max",
  "qwen3.8-27b-4bit",
  "gemini-4-argon",
  "hy4",
  "hy4-flash-free",
  "qwen4-max",
  "longcat-2.5",
  "hungerg-free",
  "gemini-decision-1",
  "gpt-6-luna-decision",
];

/**
 * Whether a profile built from `presetId` + `modelId` will stream `reasoning_content`.
 * Drives the synced `supports_reasoning` flag, which in turn gates the Think row in the UI:
 * claiming a channel the model never uses makes the timeline lie, so the overrides matter
 * as much as the preset default.
 */
export function modelSupportsReasoning(presetId: ProviderPresetId, modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (NON_REASONING_MODEL_IDS.includes(id)) return false;
  if (REASONING_CAPABLE_MODEL_IDS.includes(id)) return true;
  return providerPreset(presetId).defaultSupportsReasoning === true;
}

/** Whether a profile built from `presetId` + `modelId` accepts image blocks. */
export function modelSupportsVision(presetId: ProviderPresetId, modelId: string): boolean {
  if (VISION_CAPABLE_MODEL_IDS.includes(modelId.trim().toLowerCase())) return true;
  return providerPreset(presetId).defaultSupportsVision === true;
}

/** Preset whose wire values match the stored settings; `custom` when none does. */
export function presetForSettings(provider: string, baseUrl: string): ProviderPresetId {
  const url = baseUrl.trim().replace(/\/+$/, "");
  const candidates = PROVIDER_PRESETS.filter((p) => p.id !== "custom" && p.provider === provider);
  for (const p of candidates) {
    if (url === "" ? p.id === (provider === "anthropic" ? "anthropic" : "openai") : url === p.baseUrl.replace(/\/+$/, "")) return p.id;
  }
  // 清单里的端点可能与 OpenAI 兼容路径差一个 /v1（清单写根地址，用户存的是 .../v1），
  // 精确匹配不到时再去掉两边尾部的 /v1 比一次，免得同一个厂商被判成自定义。
  const bare = url.replace(/\/(v1|openai)$/, "");
  if (bare !== "") {
    for (const p of candidates) {
      const presetBare = p.baseUrl.trim().replace(/\/+$/, "").replace(/\/(v1|openai)$/, "");
      if (presetBare !== "" && bare === presetBare) return p.id;
    }
  }
  return "custom";
}

/** Environment variable names suggested for CLI / daemon when using this preset. */
export function apiKeyEnvNamesForPreset(id: ProviderPresetId): readonly string[] {
  switch (id) {
    case "groq":
      return ["GROQ_API_KEY"];
    case "gemini":
      return ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
    case "anthropic":
      return ["ANTHROPIC_API_KEY"];
    case "deepseek":
      return ["DEEPSEEK_API_KEY"];
    case "qwen":
      return ["DASHSCOPE_API_KEY"];
    case "opencode":
      return ["OPENCODE_API_KEY"];
    case "ollama":
      return [];
    default:
      return ["OPENAI_API_KEY"];
  }
}

// ---------------------------------------------------------------------------
// Connection test (shared shapes; the HTTP call lives in main/model-probe.ts)
// ---------------------------------------------------------------------------

export interface ModelProbeRequest {
  provider: WireProvider;
  baseUrl: string;
  apiKey: string;
  /** Model the user intends to use; reported as `modelListed` when the endpoint lists models. */
  modelId: string;
  /** When `apiKey` is empty, main resolves the encrypted per-model key for probes. */
  secretModelId?: string;
}

/**
 * Why a probe failed. Each value maps to one actionable sentence in the UI;
 * `detail` carries the raw status / error text for the log line.
 */
export type ModelProbeFailure =
  | "missing_key"
  | "invalid_url"
  | "dns"
  | "refused"
  | "timeout"
  | "tls"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "server_error"
  | "http"
  | "invalid_response";

export type ModelProbeResult =
  | { ok: true; latencyMs: number; models: string[]; /** null when the endpoint does not list models. */ modelListed: boolean | null; endpoint: string }
  | { ok: false; reason: ModelProbeFailure; detail: string; endpoint: string };

/** Upper bound for the models list returned to the renderer; the wizard shows a handful. */
export const PROBE_MODELS_MAX = 50;
