// Model picker options derived from settings.
//
// `nerve.agent.model.{provider,id,baseUrl}` define the default entry;
// `nerve.agent.model.presets` lists additional `provider/model_id` strings. The
// daemon-default entry (empty ModelSpec → `config.toml [model]`) is always first.

import type { ModelOption } from "./model";
import { AUTO_MODEL_ID, DAEMON_DEFAULT_MODEL_ID, PROFILE_MODEL_ID_PREFIX, profileModelId } from "./model";
export { AUTO_MODEL_ID, DAEMON_DEFAULT_MODEL_ID, PROFILE_MODEL_ID_PREFIX, profileModelId } from "./model";
import { SHIPPED_BUILTIN_MODELS } from "./builtin-models";
import { modelInfoFor } from "./model-info";
import { inferModelVendor, type ModelPickerSource } from "./model-vendor";
import type { DaemonModelCatalog, ModelSpecProto } from "./protocol";

export interface ModelSettings {
  provider: string;
  modelId: string;
  baseUrl: string;
  presets: string[];
  /** Desktop: full model list with enable flags; when set, drives the composer picker. */
  userModels?: readonly UserModelRef[];
  /** Daemon profile names disabled in settings (not offered in composer). */
  disabledDaemonProfiles?: readonly string[];
}

/** Minimal shape for desktop user model entries in the shared picker. */
export interface UserModelRef {
  id: string;
  presetId: string;
  modelId: string;
  baseUrl: string;
  enabled: boolean;
  /** Display label in composer; falls back to preset/model id when absent. */
  label?: string;
  /** 「服务商账号」id：同一厂商可以有多份 Key，Code 回写时靠它把条目归回原账号。 */
  accountId?: string;
  /** 账号显示名（未起名时是厂商名），Composer 分组头优先用它。 */
  accountLabel?: string;
  /** Explicit override; when absent the daemon catalog profile of the same name wins. */
  supportsReasoning?: boolean;
}

export const DAEMON_DEFAULT_OPTION: ModelOption = {
  id: DAEMON_DEFAULT_MODEL_ID,
  label: "daemon default",
  provider: "",
  modelId: "",
  baseUrl: "",
};

/** Composer entry: daemon routes by approval mode (`ModelSpec.profile = "auto"`). */
export const AUTO_MODEL_OPTION: ModelOption = {
  id: AUTO_MODEL_ID,
  label: "auto",
  provider: "",
  modelId: "",
  baseUrl: "",
  pickerSource: "routing",
  vendorId: "auto",
};

/** Legacy profile name before ling1.0 rename; hidden and aliased in the picker. */
export const LEGACY_COMPOSER_PROFILE = "composer";

/** Wire name written to config.toml / ModelSpec.profile (no dots). */
export const LING_PROFILE_WIRE = "ling1_0";

/** User-facing picker label for the Cursor Composer proxy profile. */
export const LING_PROFILE_LABEL = "ling1.0";

/** @deprecated Use LING_PROFILE_WIRE / LING_PROFILE_LABEL. */
export const LING_PROFILE_NAME = LING_PROFILE_LABEL;

/** Profiles omitted from the picker (legacy Cursor proxy aliases). */
export const HIDDEN_DAEMON_PROFILES = new Set([LEGACY_COMPOSER_PROFILE, LING_PROFILE_WIRE, "ling1.0"]);

/** dsh-pet 托管块的 profile 前缀（`# >>> laji-pet-model-profiles`）：桌宠专用，不进 agent 视图。 */
export const PET_PROFILE_PREFIX = "pet-";

export function isPetManagedProfile(name: string): boolean {
  return name.startsWith(PET_PROFILE_PREFIX);
}

/** 「造梦AI」工作室皮肤托管块的 profile 前缀：只在该皮肤自己的选择器里出现。 */
export const STUDIO_PROFILE_PREFIX = "zuomeng-";

export function isStudioManagedProfile(name: string): boolean {
  return name.startsWith(STUDIO_PROFILE_PREFIX);
}

/** Picker order after `auto`. Unknown profiles sort after these. */
export const PROFILE_PICKER_ORDER = ["deepseek", "ollama"] as const;

/** Map daemon profile wire names to composer picker labels (no provider/wire text). */
export function profilePickerLabel(name: string): string {
  if (name === LEGACY_COMPOSER_PROFILE || name === "ling1.0" || name === LING_PROFILE_WIRE) return LING_PROFILE_LABEL;
  return name;
}

/** Normalize legacy/invalid profile ids before CreateRun. */
export function normalizeProfileWire(name: string): string {
  if (name === LEGACY_COMPOSER_PROFILE || name === "ling1.0") return LING_PROFILE_WIRE;
  return name;
}

/**
 * Parse a `provider/model_id` preset. Only the first `/` separates the provider,
 * so ids like `anthropic/claude-3-5/sonnet` keep the remainder intact. A token
 * without `/` is treated as a model id for the daemon-default provider.
 */
export function parseModelPreset(raw: string): { provider: string; modelId: string } | null {
  const s = raw.trim();
  if (s === "") return null;
  const slash = s.indexOf("/");
  if (slash < 0) return { provider: "", modelId: s };
  const provider = s.slice(0, slash).trim();
  const modelId = s.slice(slash + 1).trim();
  if (modelId === "") return null;
  return { provider, modelId };
}

export function modelOptionId(provider: string, modelId: string): string {
  if (modelId === "") return DAEMON_DEFAULT_MODEL_ID;
  return provider === "" ? modelId : `${provider}/${modelId}`;
}

function userModelPickerLabel(m: UserModelRef): string {
  const label = m.label?.trim();
  if (label) return label;
  // 厂商名单独出现在分组头和触发位上，行内只留模型名；带上 presetId 会读成“openrouter / x”。
  return m.modelId.trim() || m.id;
}

function profileSortIndex(name: string): number {
  const label = profilePickerLabel(name);
  const idx = (PROFILE_PICKER_ORDER as readonly string[]).indexOf(label);
  return idx >= 0 ? idx : PROFILE_PICKER_ORDER.length;
}

function pushProfileOption(
  options: ModelOption[],
  seen: Set<string>,
  profileName: string,
  label: string,
  provider: string,
  modelId: string,
  baseUrl: string,
  pickerSource: ModelPickerSource,
  presetId?: string,
  supportsReasoning?: boolean,
) {
  const id = profileModelId(profileName);
  if (seen.has(id)) return;
  seen.add(id);
  // Reasoning capability: daemon catalog verdict first; when the catalog hasn't loaded
  // (or the row is a shipped built-in) fall back to the product info table so the
  // thinking-effort selector still works instead of rendering dead text.
  const info = modelInfoFor({ modelId, profileName, presetId }) ?? undefined;
  options.push({
    id,
    label,
    provider,
    modelId,
    baseUrl,
    pickerSource,
    vendorId: inferModelVendor({ presetId, profileName, modelId, label, provider }),
    supportsReasoning: supportsReasoning ?? info?.reasoning,
    info,
  });
}

/** Profiles the picker must not list, while `auto` keeps routing to them. */
export interface ModelPickerVisibility {
  hiddenProfiles?: ReadonlySet<string>;
  /** Hide the shipped catalog rows too ("only auto" surfaces). */
  hideShippedBuiltins?: boolean;
}

/** Composer picker: `auto` first, then enabled user models and daemon profiles. */
export function buildModelOptions(
  settings: ModelSettings,
  visibility?: ModelPickerVisibility,
): { options: ModelOption[]; defaultId: string } {
  return mergeModelOptions(settings, null, visibility);
}

/** Merge settings + daemon catalog into composer picker options. */
export function mergeModelOptions(
  settings: ModelSettings,
  catalog: DaemonModelCatalog | null,
  visibility?: ModelPickerVisibility,
): { options: ModelOption[]; defaultId: string } {
  const hidden = visibility?.hiddenProfiles;
  const options: ModelOption[] = [AUTO_MODEL_OPTION];
  const seen = new Set<string>([AUTO_MODEL_ID]);
  const disabledDaemon = new Set(settings.disabledDaemonProfiles ?? []);
  const userProfileNames = new Set<string>();
  /** Desktop user models mirror `config.toml` profiles by name → catalog carries the real verdict. */
  const catalogReasoning = new Map<string, boolean>(
    (catalog?.profiles ?? []).map((p) => [p.name, p.supportsReasoning]),
  );

  for (const m of settings.userModels ?? []) {
    if (!m.enabled) continue;
    if (hidden?.has(m.id)) continue;
    userProfileNames.add(m.id);
    pushProfileOption(
      options,
      seen,
      m.id,
      userModelPickerLabel(m),
      "",
      m.modelId,
      m.baseUrl,
      "custom",
      m.presetId,
      m.supportsReasoning ?? catalogReasoning.get(m.id),
    );
  }

  const catalogProfiles = [...(catalog?.profiles ?? [])].sort(
    (a, b) => profileSortIndex(a.name) - profileSortIndex(b.name) || a.name.localeCompare(b.name),
  );
  for (const p of catalogProfiles) {
    if (HIDDEN_DAEMON_PROFILES.has(p.name)) continue;
    if (hidden?.has(p.name)) continue;
    if (isPetManagedProfile(p.name)) continue; // 桌宠托管块：只在 pet 侧可选
    if (isStudioManagedProfile(p.name)) continue; // 造梦AI 托管块：只在该皮肤内可选
    if (disabledDaemon.has(p.name)) continue;
    if (userProfileNames.has(p.name)) continue;
    pushProfileOption(
      options,
      seen,
      p.name,
      profilePickerLabel(p.name),
      p.provider,
      p.modelId,
      "",
      "builtin",
      undefined,
      p.supportsReasoning,
    );
  }

  for (const b of SHIPPED_BUILTIN_MODELS) {
    if (visibility?.hideShippedBuiltins) continue;
    if (hidden?.has(b.name)) continue;
    if (disabledDaemon.has(b.name)) continue;
    if (userProfileNames.has(b.name)) continue;
    // Always listed (user-facing parity with billing products). A shipped built-in the
    // daemon has no `[[model.profiles]]` entry for is still safe to *show*: sending it
    // goes through `unresolvableProfileName` → decisive fallback + notice, never a
    // failed CreateRun. Only hiding them would leave the menu with Auto + customs.
    pushProfileOption(
      options,
      seen,
      b.name,
      `${b.label} / ${b.modelId}`,
      b.provider,
      b.modelId,
      "",
      "builtin",
    );
  }

  return { options, defaultId: AUTO_MODEL_ID };
}

/**
 * Name of a `profile:` selection the daemon cannot resolve, or `null` when the
 * selection is safe to send.
 *
 * `auto`, the daemon default and inline `provider` + `model_id` specs are resolved by the
 * daemon without a named profile, so they are always runnable. A `profile:<name>` option is
 * only runnable when `config.toml` defines `[[model.profiles]] name = "<name>"` — the live
 * `ListModelProfiles` catalog is the authority for that. Callers use the returned name to
 * either repair the config or fall back, instead of letting `CreateRun` fail with
 * "unknown model profile".
 */
export function unresolvableProfileName(
  modelId: string,
  catalogProfileNames: ReadonlySet<string>,
): string | null {
  if (!modelId.startsWith(PROFILE_MODEL_ID_PREFIX)) return null;
  const profile = normalizeProfileWire(modelId.slice(PROFILE_MODEL_ID_PREFIX.length));
  if (profile === "" || profile === AUTO_MODEL_ID) return null;
  return catalogProfileNames.has(profile) ? null : profile;
}

/**
 * Verdict for the renderer's pre-send gate. The renderer only consumes the conclusion —
 * normalization stays on this side so both senders (App and the editor panel) agree.
 */
export interface SendModelVerdict {
  /** daemon catalog known (daemon disconnected / catalog never fetched → false). */
  catalogKnown: boolean;
  /** true = safe to send as-is. */
  resolvable: boolean;
  /** Normalized profile name the daemon would reject; non-`null` only when `catalogKnown && !resolvable`. */
  missing: string | null;
  /** Dialog candidates: always `ModelOption.id` (`profile:<name>` / `auto` / daemon default), never bare strings. */
  candidates: readonly ModelOption[];
}

/**
 * Keep only the entries the daemon can resolve; `auto`, the daemon default and inline
 * `provider` + `model_id` ids run without a named profile, so they are always kept.
 */
export function resolvableModelOptions(
  options: readonly ModelOption[],
  catalogProfileNames: ReadonlySet<string>,
): ModelOption[] {
  return options.filter((o) => unresolvableProfileName(o.id, catalogProfileNames) === null);
}

/** Attach configured `baseUrl` when a picker entry omitted it (bare preset ids, legacy memory). */
export function enrichModelOption(option: ModelOption, settings: ModelSettings): ModelOption {
  const baseUrl = settings.baseUrl.trim();
  const provider = settings.provider.trim();
  if (baseUrl === "" || option.baseUrl.trim() !== "") return option;
  const optProvider = option.provider.trim();
  if (optProvider !== "" && provider !== "" && optProvider !== provider) return option;
  return {
    ...option,
    provider: optProvider !== "" ? optProvider : provider,
    baseUrl,
  };
}

export function findModelOption(options: readonly ModelOption[], id: string | null): ModelOption | null {
  if (id === null) return null;
  return options.find((o) => o.id === id) ?? null;
}

export type ModelSelectionMatch = "exact" | "daemon-label" | "fallback";

/** `provider/model_id` display label (run summary), never a composer picker id. */
export function isDaemonModelLabel(id: string): boolean {
  if (id === DAEMON_DEFAULT_MODEL_ID || id === AUTO_MODEL_ID || id.startsWith(PROFILE_MODEL_ID_PREFIX)) return false;
  return parseModelPreset(id) !== null;
}

/**
 * Normalize an incoming composer selection to a real picker option.
 *
 * History carries the daemon-side `provider/model_id` label (`RunSummary.model`), not a picker id
 * (`auto` / `profile:<name>`). Switching to such a session posts that label back as the user's
 * choice; exact-match-only resolution then reports it as an unknown model and silently drops the
 * session to `auto`. `match` lets the caller stay quiet on an equivalent relabel (`daemon-label`)
 * and only warn when the id is genuinely unknown (`fallback`).
 */
export function resolveModelSelection(
  options: readonly ModelOption[],
  candidate: string | null,
  fallbackId: string,
): { id: string; match: ModelSelectionMatch } {
  if (candidate !== null && findModelOption(options, candidate)) return { id: candidate, match: "exact" };
  const relabeled = pickerIdForDaemonLabel(options, candidate);
  if (relabeled !== null) return { id: relabeled, match: "daemon-label" };
  return { id: fallbackId, match: "fallback" };
}

/**
 * `provider/model_id` → `profile:<name>`, only when the mapping is unambiguous.
 * Provider match wins; a lone model-id match covers user models (they carry no provider).
 * Two profiles on the same model id with no provider tie-breaker is a real ambiguity — the
 * caller keeps its fallback instead of guessing a model the user never picked.
 */
function pickerIdForDaemonLabel(options: readonly ModelOption[], candidate: string | null): string | null {
  if (candidate === null) return null;
  const parsed = parseModelPreset(candidate);
  if (parsed === null) return null;
  const sameModel = options.filter(
    (o) => o.id.startsWith(PROFILE_MODEL_ID_PREFIX) && o.modelId === parsed.modelId,
  );
  if (sameModel.length === 0) return null;
  const sameProvider = sameModel.filter((o) => parsed.provider !== "" && o.provider === parsed.provider);
  const providerHit = sameProvider.length === 1 ? sameProvider[0] : undefined;
  if (providerHit) return providerHit.id;
  const lone = sameModel.length === 1 ? sameModel[0] : undefined;
  return lone?.id ?? null;
}

/** Map composer selection → gRPC `ModelSpec` for CreateRun. */
export function modelSpecForCreateRun(
  modelId: string,
  option: ModelOption,
  effortBudget?: number,
  contextBudget?: number,
): ModelSpecProto {
  const effort =
    effortBudget !== undefined && effortBudget > 0
      ? { reasoning_budget_tokens: Math.round(effortBudget) }
      : {};
  // Request-level context window: only sent when the user consciously picked a smaller
  // window; the daemon additionally guards against values larger than the real one.
  const ctx =
    contextBudget !== undefined && contextBudget > 0
      ? { max_context_tokens: Math.round(contextBudget) }
      : {};
  const extra = { ...effort, ...ctx };
  if (modelId === DAEMON_DEFAULT_MODEL_ID) {
    return { provider: "", model_id: "", base_url: "", profile: "", ...extra };
  }
  if (modelId === AUTO_MODEL_ID) {
    return { provider: "", model_id: "", base_url: "", profile: "auto", ...extra };
  }
  if (modelId.startsWith(PROFILE_MODEL_ID_PREFIX)) {
    let profile = normalizeProfileWire(modelId.slice(PROFILE_MODEL_ID_PREFIX.length));
    return {
      provider: "",
      model_id: "",
      base_url: "",
      profile,
      ...extra,
    };
  }
  return {
    provider: option.provider,
    model_id: option.modelId,
    base_url: option.baseUrl,
    profile: "",
    ...extra,
  };
}
