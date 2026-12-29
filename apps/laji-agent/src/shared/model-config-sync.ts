// Sync Laji-managed model profiles into daemon `config.toml`. User-enabled models
// drive AUTO routing via `[model.routing.by_approval_mode]`.

import { providerPreset, modelSupportsReasoning, modelSupportsVision } from "./providers";
import {
  autoRoutingProfileForModels,
  modelApiKeyEnv,
  wireProviderForEntry,
  type UserModelEntry,
} from "./user-models";
import { tomlString } from "./mcp-config";
import { parseToml, type TomlTable, type TomlValue } from "./toml";

const BEGIN = "# >>> laji-model-profiles (managed by Laji Desktop)";
const END = "# <<< laji-model-profiles";

export interface ModelConfigSyncResult {
  text: string;
  changed: boolean;
}

export interface ModelConfigSyncOptions {
  /** When set, writes `api_key` into each profile (local config.toml only). */
  resolveApiKey?: (modelId: string) => string | null | undefined;
}

/** Replace or insert the managed model block; other sections are preserved. */
export function syncModelProfilesBlock(
  current: string | null,
  models: readonly UserModelEntry[],
  opts: ModelConfigSyncOptions = {},
): ModelConfigSyncResult {
  if (current === null || current.trim() === "") {
    const block = renderManagedBlock(models, autoRoutingProfileForModels(models), opts.resolveApiKey);
    return { text: `${block}\n`, changed: true };
  }

  // Strip every managed block first so a missing END marker or duplicate BEGIN cannot corrupt config.toml.
  let stripped = stripOrphanManagedFragments(current);
  const legacyMarkers: [string, string][] = [
    [BEGIN, END],
    ["# >>> cortex-model-profiles (managed by Cortex Desktop)", "# <<< cortex-model-profiles"],
    ["# >>> cortex-model-profiles (managed by Laji Desktop)", "# <<< cortex-model-profiles"],
  ];
  while (true) {
    let removed = false;
    for (const [begin, end] of legacyMarkers) {
      const beginIdx = stripped.indexOf(begin);
      if (beginIdx < 0) continue;
      const endIdx = stripped.indexOf(end, beginIdx);
      if (endIdx > beginIdx) {
        const after = endIdx + end.length;
        stripped = `${stripped.slice(0, beginIdx)}${stripped.slice(after)}`;
        removed = true;
      } else {
        stripped = stripped.slice(0, beginIdx);
        removed = true;
      }
    }
    if (!removed) break;
  }

  const trimmed = stripped.trimEnd();
  const config = asTomlTable(parseToml(trimmed.replace(/\r\n/g, "\n")).model);
  const existingProfiles = Array.isArray(config?.profiles) ? config.profiles : [];
  const existingNames = new Set(existingProfiles.map((profile) => asTomlTable(profile)?.name));
  const routing = asTomlTable(config?.routing);
  // Manual profiles and standalone Laji Code's Auto profiles can already be in the shared TOML.
  const profiles = models.filter((model) => !existingNames.has(model.id));
  const routingProfile = routing?.by_approval_mode !== undefined || routing?.default
    ? null
    : autoRoutingProfileForModels(models);
  const block = renderManagedBlock(profiles, routingProfile, opts.resolveApiKey);
  const next = trimmed === "" ? `${block}\n` : `${trimmed}\n\n${block}\n`;
  const text = next.endsWith("\n") ? next : `${next}\n`;
  const previousBlock = extractManagedBlock(current);
  const blockDrift =
    previousBlock === null || normalizeManagedBlockText(previousBlock) !== normalizeManagedBlockText(block);
  const bodyDrift = current.replace(/\r\n/g, "\n").trimEnd() !== text.replace(/\r\n/g, "\n").trimEnd();
  return { text, changed: blockDrift || bodyDrift };
}

function asTomlTable(value: TomlValue | undefined): TomlTable | undefined {
  return typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/**
 * Remove a managed END marker (and preceding model profiles/routing) when the matching
 * BEGIN marker is missing — a partial Desktop sync left duplicate `[model.routing.*]` keys.
 */
export function stripOrphanManagedFragments(text: string): string {
  let out = text;
  while (true) {
    const endIdx = out.indexOf(END);
    if (endIdx < 0) break;
    const beginIdx = out.indexOf(BEGIN);
    if (beginIdx >= 0 && beginIdx < endIdx) break;
    const prefix = out.slice(0, endIdx);
    const modelStart = findFirstModelSectionStart(prefix);
    if (modelStart >= 0) {
      out = `${prefix.slice(0, modelStart).replace(/\s+$/, "")}${out.slice(endIdx + END.length)}`;
    } else {
      out = `${prefix}${out.slice(endIdx + END.length)}`;
    }
  }
  return out.replace(/\n{3,}/g, "\n\n");
}

function findFirstModelSectionStart(text: string): number {
  const needles = ["[[model.profiles]]", "[model.routing.by_approval_mode]"] as const;
  let best = -1;
  for (const needle of needles) {
    const idx = text.indexOf(needle);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  return best;
}

function extractManagedBlock(current: string): string | null {
  const beginIdx = current.indexOf(BEGIN);
  if (beginIdx < 0) return null;
  const endIdx = current.indexOf(END, beginIdx);
  if (endIdx <= beginIdx) return null;
  return current.slice(beginIdx, endIdx + END.length);
}

/** Ignore CRLF vs LF when comparing managed blocks (Windows config.toml). */
function normalizeManagedBlockText(block: string): string {
  return block.replace(/\r\n/g, "\n").trimEnd();
}

function renderManagedBlock(
  models: readonly UserModelEntry[],
  routingProfile: string | null,
  resolveApiKey?: (modelId: string) => string | null | undefined,
): string {
  const lines: string[] = [BEGIN, ""];
  for (const m of models.filter((e) => e.enabled)) {
    lines.push(...renderUserProfile(m, resolveApiKey?.(m.id)));
    lines.push("");
  }
  // No enabled model → no routing section. Every key is optional in the engine (an empty one
  // falls back to `[model.routing].default`), while an unknown name fails config validation and
  // the engine never starts — so writing nothing is strictly safer than writing a placeholder.
  if (routingProfile !== null) {
    lines.push("[model.routing.by_approval_mode]");
    lines.push(`ask = ${tomlString(routingProfile)}`);
    lines.push(`auto = ${tomlString(routingProfile)}`);
    lines.push(`read_only = ${tomlString(routingProfile)}`);
    lines.push(`plan = ${tomlString(routingProfile)}`);
    lines.push(`debug = ${tomlString(routingProfile)}`);
    lines.push("");
  }
  lines.push(END);
  return lines.join("\n");
}

function renderUserProfile(m: UserModelEntry, apiKey?: string | null): string[] {
  const preset = providerPreset(m.presetId);
  const provider = wireProviderForEntry(m);
  const lines = [
    "[[model.profiles]]",
    `name = ${tomlString(m.id)}`,
    `provider = ${tomlString(provider)}`,
    `model_id = ${tomlString(m.modelId.trim())}`,
  ];
  const baseUrl = m.baseUrl.trim();
  if (baseUrl !== "") lines.push(`base_url = ${tomlString(baseUrl)}`);
  const key = apiKey?.trim();
  if (key) lines.push(`api_key = ${tomlString(key)}`);
  if (preset.requiresApiKey) {
    lines.push(`api_key_env = ${tomlString(modelApiKeyEnv(m.id))}`);
  } else {
    lines.push("api_key_required = false");
  }
  if (preset.defaultSupportsVision || modelSupportsVision(m.presetId, m.modelId)) {
    lines.push("supports_vision = true");
  }
  // OpenCode Go/Zen rejects chat requests without a session header (400 MissingSessionID);
  // a stable per-profile id satisfies routing and keeps prompt-cache affinity.
  if (m.presetId === "opencode" || m.presetId === "opencode-go") {
    lines.push(`extra_headers = { "x-opencode-session" = ${tomlString(`laji-${m.id}`)} }`);
  }
  // Without this the daemon never enables thinking on the wire, and the UI cannot tell a
  // reasoning model from a plain one — both land on the text-sniffing fallback.
  if (modelSupportsReasoning(m.presetId, m.modelId)) {
    lines.push("supports_reasoning = true");
  }
  return lines;
}
