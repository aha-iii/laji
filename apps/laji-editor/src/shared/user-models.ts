// User-facing model entries for Laji Desktop settings.

import {
  PROVIDER_PRESETS,
  providerPreset,
  type ProviderPresetId,
  type WireProvider,
} from "./providers";

/** Bundled Cursor composer proxy profile; always synced, never listed in the model settings UI. */
export const COMPOSER_PROFILE_NAME = "composer";

export interface UserModelEntry {
  /** Stable id; also used as `[[model.profiles]].name` after sync to config.toml. */
  id: string;
  presetId: ProviderPresetId;
  modelId: string;
  baseUrl: string;
  enabled: boolean;
}

/**
 * Pick the profile AUTO routes to: `deepseek` when enabled, else the first enabled model.
 *
 * `null` when nothing is enabled. Never invent a name here — `[model.routing.by_approval_mode]`
 * pointing at a profile that does not exist aborts engine startup, while omitting the section
 * simply falls back to `[model.routing].default`.
 */
export function autoRoutingProfileForModels(models: readonly UserModelEntry[]): string | null {
  const enabled = models.filter((m) => m.enabled);
  return enabled.find((m) => m.id === "deepseek")?.id ?? enabled[0]?.id ?? null;
}

/** Presets shown in the add-model form. */
export const USER_FACING_PRESET_IDS: readonly ProviderPresetId[] = PROVIDER_PRESETS.map((p) => p.id);

export function modelApiKeyEnv(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
  return `NERVE_MODEL_${safe}`;
}

const PROFILE_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Repair a persisted model id so it is a valid `[[model.profiles]].name`.
 * Older builds derived ids from the model id and kept `.`, which the daemon rejects.
 */
export function profileIdFromId(rawId: string, presetId: string, modelId: string): string {
  const trimmed = rawId.trim();
  if (trimmed !== "" && PROFILE_ID_RE.test(trimmed)) return trimmed;
  return slugModelId(presetId, modelId);
}

export function wireProviderForEntry(entry: UserModelEntry): WireProvider {
  if (entry.presetId === "custom") {
    return entry.baseUrl.includes("anthropic.com") ? "anthropic" : "openai_compatible";
  }
  return providerPreset(entry.presetId).provider;
}

export function displayLabelForEntry(entry: UserModelEntry): string {
  const preset = providerPreset(entry.presetId);
  if (entry.presetId === "custom") return entry.modelId.trim() || preset.label;
  return `${preset.label} / ${entry.modelId.trim() || preset.defaultModelId}`;
}

export function newUserModelFromPreset(presetId: ProviderPresetId, modelIdOverride = ""): UserModelEntry {
  const preset = providerPreset(presetId);
  const modelId = modelIdOverride.trim() || preset.defaultModelId;
  const id = slugModelId(presetId, modelId);
  return {
    id,
    presetId,
    modelId,
    baseUrl: preset.baseUrl,
    enabled: true,
  };
}

/** Update fields on an existing user model; profile id stays stable for secrets / config.toml. */
export function updateUserModelEntry(
  prev: UserModelEntry,
  presetId: ProviderPresetId,
  modelId: string,
  baseUrlOverride?: string,
): UserModelEntry {
  const preset = providerPreset(presetId);
  const mid = modelId.trim() || preset.defaultModelId;
  return {
    ...prev,
    presetId,
    modelId: mid,
    baseUrl: presetId === "custom" ? (baseUrlOverride?.trim() ?? prev.baseUrl) : preset.baseUrl,
  };
}

function slugModelId(presetId: string, modelId: string): string {
  // `.` helps readability but must not reach `[[model.profiles]].name`,
  // which the daemon validates against `[A-Za-z0-9_-]+`.
  const base = modelId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/[.]/g, "-").replace(/^-+|-+$/g, "");
  const slug = base === "" ? presetId : `${presetId}-${base}`.slice(0, 48);
  return slug.toLowerCase();
}

export function defaultUserModels(): UserModelEntry[] {
  return [entryFromPreset("deepseek", true), entryFromPreset("ollama", true)];
}

function entryFromPreset(presetId: ProviderPresetId, enabled: boolean): UserModelEntry {
  const preset = providerPreset(presetId);
  return {
    id: presetId,
    presetId,
    modelId: preset.defaultModelId,
    baseUrl: preset.baseUrl,
    enabled,
  };
}

/** Build entries from legacy `provider` / `modelId` / `presets` settings. */
export function migrateLegacyModels(
  provider: string,
  modelId: string,
  baseUrl: string,
  presets: string[],
): UserModelEntry[] {
  const out: UserModelEntry[] = [];
  const seen = new Set<string>();

  const push = (entry: UserModelEntry) => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    out.push(entry);
  };

  if (modelId.trim() !== "" && !isLegacyCursorProxy(provider, baseUrl, modelId)) {
    const presetId = inferPresetId(provider, baseUrl);
    push({
      id: slugModelId(presetId, modelId),
      presetId,
      modelId: modelId.trim(),
      baseUrl: baseUrl.trim() || providerPreset(presetId).baseUrl,
      enabled: true,
    });
  }

  for (const raw of presets) {
    const slash = raw.indexOf("/");
    const p = slash >= 0 ? raw.slice(0, slash).trim() : provider.trim();
    const mid = slash >= 0 ? raw.slice(slash + 1).trim() : raw.trim();
    if (mid === "" || isLegacyCursorProxy(p, baseUrl, mid)) continue;
    const presetId = inferPresetId(p, baseUrl);
    push({
      id: slugModelId(presetId, mid),
      presetId,
      modelId: mid,
      baseUrl: baseUrl.trim() || providerPreset(presetId).baseUrl,
      enabled: true,
    });
  }

  if (out.length === 0) return defaultUserModels();
  return out;
}

/** Drop legacy Cursor inference proxy entries from migrated settings. */
function isLegacyCursorProxy(provider: string, baseUrl: string, modelId: string): boolean {
  if (modelId.trim() === "composer-2.5" && baseUrl.includes(":8787")) return true;
  return provider.trim() === "openai_compatible" && baseUrl.includes(":8787");
}

function inferPresetId(provider: string, baseUrl: string): ProviderPresetId {
  const url = baseUrl.trim().replace(/\/+$/, "");
  for (const p of PROVIDER_PRESETS) {
    if (p.id === "custom") continue;
    if (p.provider !== provider.trim()) continue;
    if (url === "" || url === p.baseUrl.replace(/\/+$/, "")) return p.id;
  }
  return "custom";
}
