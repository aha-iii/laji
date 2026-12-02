// Resolve the model label shown on run failure cards (requested picker id vs gateway profile / wire model).

import type { RunItem, RunView } from "./model";
import { AUTO_MODEL_ID, DAEMON_DEFAULT_MODEL_ID } from "./model";
import { PROFILE_MODEL_ID_PREFIX } from "./models";

/** Stable daemon codes that indicate model / provider failure. */
export function isModelRelatedErrorCode(code: string): boolean {
  return code === "model_error" || code === "no_tools";
}

const MODEL_ERROR_TITLE_PREFIXES = [
  "run.error.missingKey",
  "run.error.modelNotFound",
  "run.error.unauthorized",
  "run.error.rateLimited",
  "run.error.network",
  "run.error.noTools",
  "run.error.toolSchema",
] as const;

/** Whether the formatted error copy warrants showing which model was in use. */
export function shouldShowModelOnError(code: string, titleKey: string): boolean {
  if (isModelRelatedErrorCode(code)) return true;
  return MODEL_ERROR_TITLE_PREFIXES.some((p) => titleKey.startsWith(p));
}

function lastFallbackWireModel(items: readonly RunItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "modelFallback" && it.toModel.trim() !== "") return it.toModel.trim();
  }
  return "";
}

function pickerLabel(modelId: string): string {
  if (modelId === AUTO_MODEL_ID) return "AUTO";
  if (modelId === DAEMON_DEFAULT_MODEL_ID) return "daemon default";
  return modelId;
}

/**
 * Resolve a picker/profile id to its human-readable display name via `models` from the composer
 * picker (e.g. `profile:deepseek-deepseek-chat` → "lucongming-ds"). Falls back to the raw id.
 */
function displayLabel(id: string, resolveLabel?: (id: string) => string | undefined | null): string {
  if (resolveLabel) {
    const direct = resolveLabel(id)?.trim();
    if (direct) return direct;
    if (id.startsWith(PROFILE_MODEL_ID_PREFIX)) {
      const bare = resolveLabel(id.slice(PROFILE_MODEL_ID_PREFIX.length))?.trim();
      if (bare) return bare;
    }
  }
  return pickerLabel(id);
}

/** Human-readable model label for error cards; null when nothing is known. */
export function formatRunErrorModelLabel(
  run: Pick<RunView, "modelId" | "metrics" | "items">,
  resolveLabel?: (id: string) => string | undefined | null,
): string | null {
  const requested = (run.modelId ?? "").trim();
  const fallbackWire = lastFallbackWireModel(run.items);
  const profile = (run.metrics?.profile ?? "").trim();

  let effective = fallbackWire;
  if (effective === "" && profile !== "" && profile !== "auto") {
    effective = profile.includes("/") ? profile : `${PROFILE_MODEL_ID_PREFIX}${profile}`;
  }

  if (requested === "" && effective === "") return null;

  const reqLabel = requested !== "" ? displayLabel(requested, resolveLabel) : "";
  if (reqLabel !== "" && effective !== "" && effective !== requested && !(requested.startsWith(PROFILE_MODEL_ID_PREFIX) && effective === requested)) {
    return `${reqLabel} → ${displayLabel(effective, resolveLabel)}`;
  }
  return reqLabel !== "" ? reqLabel : displayLabel(effective, resolveLabel);
}
