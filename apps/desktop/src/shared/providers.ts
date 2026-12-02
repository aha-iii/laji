// Model provider presets for the first-run wizard and the settings page. A preset
// maps onto the two wire values the daemon understands (`ModelSpec.provider` =
// `openai_compatible` | `anthropic`, plus `base_url`); DeepSeek / Qwen / Ollama
// are OpenAI-compatible endpoints with a fixed base URL.
// The models endpoint is what the connection test calls (see main/model-probe.ts).

export type WireProvider = "openai_compatible" | "anthropic";

export type ProviderPresetId =
  | "groq"
  | "gemini"
  | "openai"
  | "anthropic"
  | "deepseek"
  | "qwen"
  | "ollama"
  | "custom";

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
  /** Ollama serves without credentials; everything else refuses unauthenticated calls. */
  requiresApiKey: boolean;
  /** Where to obtain a key; shown as a link. Empty for local providers. */
  keyUrl: string;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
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
    suggestedModelIds: ["deepseek-flash", "deepseek-v4-pro"],
    docsUrl: "https://api-docs.deepseek.com/",
    defaultSupportsVision: true,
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

export function providerPreset(id: ProviderPresetId): ProviderPreset {
  return PROVIDER_PRESETS.find((p) => p.id === id) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1]!;
}

/** Preset whose wire values match the stored settings; `custom` when none does. */
export function presetForSettings(provider: string, baseUrl: string): ProviderPresetId {
  const url = baseUrl.trim().replace(/\/+$/, "");
  for (const p of PROVIDER_PRESETS) {
    if (p.id === "custom") continue;
    if (p.provider !== provider) continue;
    if (url === "" ? p.id === (provider === "anthropic" ? "anthropic" : "openai") : url === p.baseUrl.replace(/\/+$/, "")) return p.id;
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
