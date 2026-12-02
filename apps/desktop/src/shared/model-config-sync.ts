// Sync Laji-managed model profiles into daemon `config.toml`. The composer
// profile (Cursor via local proxy) is always present for AUTO routing and is
// never shown in the Desktop model settings UI.

import { providerPreset } from "./providers";
import {
  COMPOSER_PROFILE_NAME,
  autoRoutingProfileForModels,
  modelApiKeyEnv,
  wireProviderForEntry,
  type UserModelEntry,
} from "./user-models";
import {
  CURSOR_INFERENCE_BASE_URL,
  CURSOR_INFERENCE_DAEMON_API_KEY,
  CURSOR_INFERENCE_DEFAULT_MODEL,
} from "./cursor-inference";
import { tomlString } from "./mcp-config";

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
  const block = renderManagedBlock(models, opts.resolveApiKey);
  if (current === null || current.trim() === "") {
    return { text: `${block}\n`, changed: true };
  }

  // Strip every managed block first so a missing END marker or duplicate BEGIN cannot corrupt config.toml.
  let stripped = current;
  while (true) {
    const beginIdx = stripped.indexOf(BEGIN);
    if (beginIdx < 0) break;
    const endIdx = stripped.indexOf(END, beginIdx);
    if (endIdx > beginIdx) {
      const after = endIdx + END.length;
      stripped = `${stripped.slice(0, beginIdx)}${stripped.slice(after)}`;
    } else {
      stripped = stripped.slice(0, beginIdx);
    }
  }

  const trimmed = stripped.replace(/\s+$/, "");
  const next = trimmed === "" ? `${block}\n` : `${trimmed}\n\n${block}\n`;
  const text = next.endsWith("\n") ? next : `${next}\n`;
  const previousBlock = extractManagedBlock(current);
  const changed =
    previousBlock === null || normalizeManagedBlockText(previousBlock) !== normalizeManagedBlockText(block);
  return { text, changed };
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

function renderManagedBlock(models: readonly UserModelEntry[], resolveApiKey?: (modelId: string) => string | null | undefined): string {
  const lines: string[] = [BEGIN, ""];
  lines.push(...renderComposerProfile());
  for (const m of models.filter((e) => e.enabled)) {
    lines.push(...renderUserProfile(m, resolveApiKey?.(m.id)));
    lines.push("");
  }
  // No enabled model means no routing target: writing a name no profile defines aborts engine
  // startup (`by_approval_mode.ask references unknown profile`), while omitting the section is
  // valid and falls back to `[model.routing].default`.
  const routingProfile = autoRoutingProfileForModels(models);
  if (routingProfile !== null) {
    lines.push("[model.routing.by_approval_mode]");
    for (const mode of ["ask", "auto", "read_only", "plan", "debug"] as const) {
      lines.push(`${mode} = ${tomlString(routingProfile)}`);
    }
  }
  lines.push("", END);
  return lines.join("\n");
}

function renderComposerProfile(): string[] {
  return [
    "[[model.profiles]]",
    `name = ${tomlString(COMPOSER_PROFILE_NAME)}`,
    `provider = "openai_compatible"`,
    `model_id = ${tomlString(CURSOR_INFERENCE_DEFAULT_MODEL)}`,
    `base_url = ${tomlString(CURSOR_INFERENCE_BASE_URL)}`,
    `api_key = ${tomlString(CURSOR_INFERENCE_DAEMON_API_KEY)}`,
    "api_key_required = false",
    "",
  ];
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
  if (preset.defaultSupportsVision) {
    lines.push("supports_vision = true");
  }
  return lines;
}
