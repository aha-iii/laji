// Shipped built-in model rows for Settings → Model (toggle-only; not user CRUD).
// Daemon may override provider/model_id when ListModelProfiles returns a match.

import type { DaemonModelCatalog } from "./protocol";
import { HIDDEN_DAEMON_PROFILES, profilePickerLabel, type ModelPickerVisibility } from "./models";

export interface SettingsBuiltinModel {
  /** Profile wire name (`ModelSpec.profile` / `disabledDaemonProfiles`). */
  name: string;
  /** Primary line in the settings card. */
  label: string;
  provider: string;
  modelId: string;
}

/** Product built-ins (Cursor-style catalog); always listed under「内置」. */
export const SHIPPED_BUILTIN_MODELS: readonly SettingsBuiltinModel[] = [
  {
    name: "deepseek",
    label: "DeepSeek",
    provider: "openai_compatible",
    modelId: "deepseek-flash",
  },
  {
    name: "grok-4.7",
    label: "Grok 4.7",
    provider: "openai_compatible",
    modelId: "grok-4.7",
  },
  {
    name: "kimi-k3",
    label: "Kimi K3",
    provider: "openai_compatible",
    modelId: "kimi-k3",
  },
  {
    name: "glm-5.3",
    label: "GLM 5.3",
    provider: "openai_compatible",
    modelId: "glm-5.3",
  },
  {
    name: "claude",
    label: "Claude",
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
  },
  {
    name: "gpt-4.1",
    label: "GPT-4.1",
    provider: "openai_compatible",
    modelId: "gpt-4.1",
  },
];

const SHIPPED_ORDER = new Map(SHIPPED_BUILTIN_MODELS.map((b, i) => [b.name, i]));

export function shippedBuiltinProfileNames(): ReadonlySet<string> {
  return new Set(SHIPPED_BUILTIN_MODELS.map((b) => b.name));
}

function displayLabel(name: string, fallback: string): string {
  const picked = profilePickerLabel(name);
  return picked === name ? fallback : picked;
}

/**
 * Built-in rows for settings UI: shipped catalog first, then extra daemon profiles
 * (e.g. org SyncPlan) that are not user-managed custom entries.
 */
export function settingsBuiltinModels(
  catalog: DaemonModelCatalog | null,
  userManagedProfileIds: ReadonlySet<string>,
  visibility?: ModelPickerVisibility,
): SettingsBuiltinModel[] {
  const byName = new Map<string, SettingsBuiltinModel>();
  const hidden = visibility?.hiddenProfiles;

  if (!visibility?.hideShippedBuiltins) {
    for (const b of SHIPPED_BUILTIN_MODELS) {
      if (hidden?.has(b.name)) continue;
      byName.set(b.name, { ...b });
    }
  }

  for (const p of catalog?.profiles ?? []) {
    if (HIDDEN_DAEMON_PROFILES.has(p.name)) continue;
    if (hidden?.has(p.name)) continue;
    if (userManagedProfileIds.has(p.name)) continue;
    const shipped = byName.get(p.name);
    if (shipped) {
      shipped.provider = p.provider;
      shipped.modelId = p.modelId;
      continue;
    }
    byName.set(p.name, {
      name: p.name,
      label: displayLabel(p.name, p.name),
      provider: p.provider,
      modelId: p.modelId,
    });
  }

  return [...byName.values()].sort((a, b) => {
    const ai = SHIPPED_ORDER.get(a.name) ?? 999;
    const bi = SHIPPED_ORDER.get(b.name) ?? 999;
    if (ai !== bi) return ai - bi;
    return a.name.localeCompare(b.name);
  });
}
