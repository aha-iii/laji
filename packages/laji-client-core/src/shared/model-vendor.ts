// Composer model picker: vendor id for mini logos + custom vs built-in styling.

export type ModelVendorId =
  | "auto"
  | "deepseek"
  | "groq"
  | "openai"
  | "anthropic"
  | "ollama"
  | "xai"
  | "moonshot"
  | "zhipu"
  | "gemini"
  | "qwen"
  | "custom";

export type ModelPickerSource = "routing" | "custom" | "builtin";

const PRESET_VENDOR_IDS = new Set<ModelVendorId>([
  "deepseek",
  "groq",
  "openai",
  "anthropic",
  "ollama",
  "gemini",
  "qwen",
]);

function inferFromText(hay: string): ModelVendorId {
  const s = hay.toLowerCase();
  if (/\bgrok\b|\bxai\b|\bx\.ai\b/.test(s)) return "xai";
  if (/\bkimi\b|moonshot/.test(s)) return "moonshot";
  if (/\bglm\b|zhipu|chatglm/.test(s)) return "zhipu";
  if (/deepseek/.test(s)) return "deepseek";
  if (/claude|anthropic/.test(s)) return "anthropic";
  if (/gpt-|gpt\d|openai|\bo[134]-/.test(s)) return "openai";
  if (/gemini/.test(s)) return "gemini";
  if (/qwen|dashscope/.test(s)) return "qwen";
  if (/groq|llama-3|mixtral/.test(s)) return "groq";
  if (/ollama|llama3|llama2/.test(s)) return "ollama";
  return "custom";
}

/** Map preset / profile / model text to a vendor logo bucket. */
export function inferModelVendor(input: {
  presetId?: string;
  profileName?: string;
  modelId?: string;
  label?: string;
  provider?: string;
}): ModelVendorId {
  const preset = input.presetId?.trim().toLowerCase() ?? "";
  if (preset !== "" && preset !== "custom" && PRESET_VENDOR_IDS.has(preset as ModelVendorId)) {
    return preset as ModelVendorId;
  }

  const provider = input.provider?.trim().toLowerCase() ?? "";
  if (provider === "anthropic") return "anthropic";

  const hay = [input.profileName, input.modelId, input.label, input.presetId].filter(Boolean).join(" ");
  return inferFromText(hay);
}
