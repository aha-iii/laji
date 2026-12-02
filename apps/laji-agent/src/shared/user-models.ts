// User-facing model entries for Laji Desktop settings.

import {
  PROVIDER_PRESETS,
  providerPreset,
  type ProviderPresetId,
  type WireProvider,
} from "./providers";
import type { UserModelRef } from "@laji/client-core/shared/models";

export interface UserModelEntry {
  /** Stable id; also used as `[[model.profiles]].name` after sync to config.toml. */
  id: string;
  presetId: ProviderPresetId;
  modelId: string;
  baseUrl: string;
  enabled: boolean;
  /** Optional display name; empty falls back to the preset / model id label. */
  name?: string;
  /**
   * 这条 profile 归属于哪个「服务商账号」（`ModelAccount.id`），也决定它读哪个 Key。
   * 缺省 = 该厂商的第一个账号（历史数据无需迁移就能读对 Key）。
   */
  accountId?: string;
}

/**
 * 同一个厂商可以加多次（比如两个不同 Key 的 OpenRouter 账号），每次是一个「账号」。
 * 账号 id 同时是 secret 槽：`provider-<presetId>`、`provider-<presetId>-2`…
 */
export interface ModelAccount {
  id: string;
  presetId: ProviderPresetId;
  /** 用户起的显示名；空则用厂商名（同厂商多账号时自动带序号）。 */
  name?: string;
  /** 账号级端点覆盖（代理 / 自建网关）；空则用厂商默认端点。 */
  baseUrl?: string;
}

/**
 * `{dataRoot}/desktop-user-models.json` 里的条目还原成 settings 条目。
 *
 * 两侧共用：Code 设置页要显示 Agent 的自定义模型，Agent 也要接受 Code 写回来的清单。
 * 未知 preset 直接丢弃 —— 不能凭空造一个 provider。
 */
export function entryFromUserModelRef(ref: UserModelRef): UserModelEntry | null {
  if (!PROVIDER_PRESETS.some((p) => p.id === ref.presetId)) return null;
  const accountId = ref.accountId?.trim() ?? "";
  return {
    id: ref.id,
    presetId: ref.presetId as ProviderPresetId,
    modelId: ref.modelId,
    baseUrl: ref.baseUrl,
    enabled: ref.enabled !== false,
    ...(ref.label && ref.label.trim() !== "" ? { name: ref.label } : {}),
    ...(accountId !== "" ? { accountId } : {}),
  };
}

/**
 * Pick the profile AUTO routes to: the first enabled entry, or `null` when there is none.
 *
 * 现在 Auto 的模型清单固定在 `shared/auto-models.ts`（它们永远排在最前且恒为启用），
 * 所以这里实际总是落到那组 Auto 档位的第一条。
 *
 * Never invent a name here. A hardcoded fallback writes a `[model.routing.by_approval_mode]`
 * value the daemon cannot resolve, and config validation then refuses to boot the engine at all
 * (an optional routing key becomes a fatal error). `null` means "no routing section".
 */
export function autoRoutingProfileForModels(models: readonly UserModelEntry[]): string | null {
  return models.find((m) => m.enabled)?.id ?? null;
}

/** Profile id the legacy DeepSeek entry resolves to after migration. */
export const DEEPSEEK_FLASH_PROFILE_ID = "deepseek-flash";

/** Legacy profile ids that may still hold the stored DeepSeek API key. */
const LEGACY_DEEPSEEK_KEY_IDS: readonly string[] = ["deepseek-deepseek-chat", "deepseek"];

/** Secret-store alias lookup: ids that may hold the key for a renamed profile. */
export function legacyModelKeyIds(id: string): readonly string[] {
  return id === DEEPSEEK_FLASH_PROFILE_ID ? LEGACY_DEEPSEEK_KEY_IDS : [];
}

/**
 * `deepseek-chat` is retired upstream (v4 naming: `deepseek-flash` / `deepseek-v4-pro`), and the
 * old slug id `deepseek-deepseek-chat` leaks into the timeline footer as the profile name. Rename
 * the legacy entry once on settings load; the stored API key stays reachable via `legacyModelKeyIds`.
 */
export function migrateLegacyDeepseekEntry(models: readonly UserModelEntry[]): UserModelEntry[] {
  const renamed = models.map((m) =>
    m.presetId === "deepseek" && m.modelId.trim() === "deepseek-chat"
      ? { ...m, id: DEEPSEEK_FLASH_PROFILE_ID, modelId: DEEPSEEK_FLASH_PROFILE_ID }
      : m,
  );
  const hasLegacy = renamed.some((m, i) => m.id === DEEPSEEK_FLASH_PROFILE_ID && m !== models[i]);
  if (!hasLegacy) return [...models];
  const seen = new Set<string>();
  const out: UserModelEntry[] = [];
  for (const m of renamed) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

/** Presets shown in the add-model form. */
export const USER_FACING_PRESET_IDS: readonly ProviderPresetId[] = PROVIDER_PRESETS.map((p) => p.id);

export function modelApiKeyEnv(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
  return `NERVE_MODEL_${safe}`;
}

/**
 * 「添加服务商」写入的是整家厂商的全部模型，key 只存一份、挂在厂商上。
 * 形状与 profile id 同构（不能有冒号：secret 文件名直接用它），且不会与真实模型 id 撞。
 */
export function providerKeyId(presetId: ProviderPresetId): string {
  return `provider-${presetId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * 账号 id 的随机尾缀。不用 1、2、3 序号：序号是「账号在列表里的位置」，删掉前面的账号就会
 * 重排，profile id 跟着漂移。这里每次创建给一个与顺序无关的唯一串，删谁都不影响别人。
 */
function newAccountUid(): string {
  return `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 历史账号 id（`provider-<presetId>`、`provider-<presetId>-2`…），只为兼容旧数据保留。 */
export function providerAccountId(presetId: ProviderPresetId, ordinal = 1): string {
  const base = providerKeyId(presetId);
  return ordinal <= 1 ? base : `${base}-${ordinal}`;
}

/**
 * 从账号 id 里取唯一尾缀：`provider-groq` → ""（历史的第一个账号，沿用无后缀 id），
 * `provider-groq-2` → "2"，`provider-groq-a3f9k2` → "a3f9k2"。
 */
export function accountUidOf(accountId: string, presetId: ProviderPresetId): string {
  const base = providerKeyId(presetId);
  if (!accountId.startsWith(`${base}-`)) return "";
  const rest = accountId.slice(base.length + 1);
  return /^[A-Za-z0-9_-]+$/.test(rest) ? rest : "";
}

/**
 * 条目归属的账号 id。
 *
 * `custom` 网关天然是「一个模型一条」，历史数据也没写 accountId，所以那里按条目 id 取槽，
 * 否则两家自定义网关会共用同一个 Key。其余厂商缺省落到第一个账号。
 */
export function entryAccountId(entry: UserModelEntry): string {
  const explicit = entry.accountId?.trim() ?? "";
  if (explicit !== "") return explicit;
  return entry.presetId === "custom" ? entry.id : providerKeyId(entry.presetId);
}

/** 同厂商的账号，按 settings 里的顺序（仅用于显示名排序，profile id 不依赖它）。 */
export function accountsForPreset(
  accounts: readonly ModelAccount[],
  presetId: ProviderPresetId,
): ModelAccount[] {
  return accounts.filter((a) => a.presetId === presetId);
}

/** 账号在所属厂商里的序号（1-based）；找不到时按 1 处理。 */
export function accountOrdinal(accounts: readonly ModelAccount[], account: ModelAccount): number {
  const index = accountsForPreset(accounts, account.presetId).findIndex((a) => a.id === account.id);
  return index < 0 ? 1 : index + 1;
}

/** 账号的显示名：用户起的名字 → 厂商名（同厂商多账号时追加序号），空则回退 id。 */
export function accountLabel(account: ModelAccount, accounts: readonly ModelAccount[]): string {
  const named = account.name?.trim() ?? "";
  if (named !== "") return named;
  const preset = providerPreset(account.presetId);
  const label = preset.label || account.presetId;
  const ordinal = accountOrdinal(accounts, account);
  return ordinal > 1 ? `${label} ${ordinal}` : label;
}

/** 创建一个新账号：id 在创建时分配唯一串并持久化，之后不再随账号顺序变化。 */
export function nextModelAccount(
  accounts: readonly ModelAccount[],
  presetId: ProviderPresetId,
  patch: { name?: string; baseUrl?: string } = {},
): ModelAccount {
  const taken = new Set(accounts.map((a) => a.id));
  const base = providerKeyId(presetId);
  let id = "";
  for (let i = 0; i < 32 && id === ""; i += 1) {
    const candidate = `${base}-${newAccountUid()}`;
    if (!taken.has(candidate)) id = candidate;
  }
  if (id === "") id = `${base}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const name = patch.name?.trim() ?? "";
  const baseUrl = patch.baseUrl?.trim() ?? "";
  return {
    id,
    presetId,
    ...(name !== "" ? { name } : {}),
    ...(baseUrl !== "" ? { baseUrl } : {}),
  };
}

/**
 * 让 `modelAccounts` 含住所有已存在的 profile：旧 settings 没有这个字段，
 * 打开设置页时按条目补出账号，否则改名 / 编辑无从下手。端点从条目回填。
 */
export function ensureModelAccounts(
  models: readonly UserModelEntry[],
  accounts: readonly ModelAccount[] = [],
): ModelAccount[] {
  const out: ModelAccount[] = accounts.map((a) => ({ ...a }));
  const seen = new Set(out.map((a) => a.id));
  for (const entry of models) {
    const id = entryAccountId(entry);
    if (seen.has(id)) continue;
    seen.add(id);
    const presetBase = providerPreset(entry.presetId).baseUrl;
    const ownBase = entry.baseUrl.trim();
    out.push({
      id,
      presetId: entry.presetId,
      ...(ownBase !== "" && ownBase !== presetBase ? { baseUrl: ownBase } : {}),
    });
  }
  return out;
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
  const customName = entry.name?.trim() ?? "";
  if (customName !== "") return customName;
  const preset = providerPreset(entry.presetId);
  if (entry.presetId === "custom") return entry.modelId.trim() || preset.label;
  return `${preset.label} / ${entry.modelId.trim() || preset.defaultModelId}`;
}

export function newUserModelFromPreset(
  presetId: ProviderPresetId,
  modelIdOverride = "",
  account?: { id: string },
): UserModelEntry {
  const preset = providerPreset(presetId);
  const modelId = modelIdOverride.trim() || preset.defaultModelId;
  const slug = slugModelId(presetId, modelId);
  // 同一厂商的多个账号可以配同一个模型：profile id 追加账号的唯一尾缀，而不是位置序号。
  const uid = account ? accountUidOf(account.id, presetId) : "";
  const id = uid === "" ? slug : `${slug}-${uid}`;
  return {
    id,
    presetId,
    modelId,
    baseUrl: preset.baseUrl,
    enabled: true,
    ...(account ? { accountId: account.id } : {}),
  };
}

/**
 * Profiles created by 「添加模型服务商」: one per suggested model of that preset, so the
 * provider's models are all selectable in the composer right after the key is stored.
 * `custom` has no suggestions — it takes the single model id the user typed.
 *
 * 去重看「服务商 + Model ID」而不是 profile id：历史条目（如迁移后的 `deepseek-flash`）
 * 的 id 与 `newUserModelFromPreset` 推导出来的不一致，按 id 判会重复写一份。
 */
export function newUserModelsForPreset(
  presetId: ProviderPresetId,
  options: {
    modelId?: string;
    baseUrl?: string;
    existing?: readonly UserModelEntry[];
    /** 要写入的模型 id；缺省用预设的推荐集（`custom` 必填）。 */
    models?: readonly string[];
    /** 写到哪个服务商账号下；缺省写第一个账号。 */
    account?: ModelAccount;
    /** 保留给调用方兼容；profile id 现在只由账号 id 决定，不再看账号顺序。 */
    accounts?: readonly ModelAccount[];
  } = {},
): UserModelEntry[] {
  const preset = providerPreset(presetId);
  const typed = options.modelId?.trim() ?? "";
  const picked = options.models?.map((m) => m.trim()).filter((m) => m !== "") ?? [];
  const modelIds =
    presetId === "custom"
      ? typed === ""
        ? []
        : [typed]
      : picked.length > 0
        ? picked
        : preset.suggestedModelIds.length > 0
          ? preset.suggestedModelIds
          : [preset.defaultModelId];
  const baseUrl = options.baseUrl?.trim() ?? "";
  const existing = options.existing ?? [];
  // 自定义网关一模型一账号（accountId 就是条目 id），所以不参与账号序号推导。
  const accountDef = presetId === "custom" ? undefined : options.account;
  const accountId = accountDef?.id ?? (presetId === "custom" ? "" : providerKeyId(presetId));
  const takenIds = new Set(existing.map((m) => m.id));
  // 去重只看同一个账号下的模型：换一个账号加同一家厂商是合法操作（不同 Key 并存）。
  const takenModels = new Set(
    existing.filter((m) => entryAccountId(m) === accountId).map((m) => `${m.presetId}\u0000${m.modelId.trim()}`),
  );
  const out: UserModelEntry[] = [];
  for (const modelId of modelIds) {
    const modelKey = `${presetId}\u0000${modelId.trim()}`;
    if (takenModels.has(modelKey)) continue;
    const entry = newUserModelFromPreset(presetId, modelId, accountDef ? { id: accountDef.id } : undefined);
    if (takenIds.has(entry.id)) continue;
    takenModels.add(modelKey);
    takenIds.add(entry.id);
    if (baseUrl !== "") entry.baseUrl = baseUrl;
    const accountBase = accountDef?.baseUrl?.trim() ?? "";
    if (accountBase !== "") entry.baseUrl = accountBase;
    out.push(entry);
  }
  return out;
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

export function withModelName(entry: UserModelEntry, name: string): UserModelEntry {
  const trimmed = name.trim();
  return trimmed === "" ? { ...entry, name: undefined } : { ...entry, name: trimmed };
}

function slugModelId(presetId: string, modelId: string): string {
  // `.` helps readability but must not reach `[[model.profiles]].name`,
  // which the daemon validates against `[A-Za-z0-9_-]+`.
  const base = modelId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/[.]/g, "-").replace(/^-+|-+$/g, "");
  const slug = base === "" ? presetId : `${presetId}-${base}`.slice(0, 48);
  return slug.toLowerCase();
}

/**
 * Out-of-box model list: our own OpenCode Go profiles only.
 *
 * No `deepseek` / `ollama` placeholder: the default the installer lands on is the company
 * OpenCode gateway, so a fresh machine can talk to a model without opening Settings first.
 * 用 `opencode-go` 而不是 `opencode`：后者在厂商清单里是 OpenCode Zen（清单未给固定端点），
 * 前者才带 `https://opencode.ai/zen/go/v1`，默认档必须开箱就能发请求。
 */
export function defaultUserModels(): UserModelEntry[] {
  return [
    newUserModelFromPreset("opencode-go", "deepseek-v4.1-flash"),
    newUserModelFromPreset("opencode-go", "glm-5.3-flash"),
  ];
}

/**
 * Merge the bundle's model list into the user's on every packaged boot.
 *
 * `settings.json` is the source of truth for `[[model.profiles]]` — `syncModelProfilesBlock`
 * re-renders the managed block from it on every start — so a target machine whose
 * settings.json predates the install keeps showing no models however complete the bundled
 * `config.toml` is.
 *
 * The target's own entries always win. An id the target already defines comes through
 * untouched — provider, base URL, model id and `enabled` flag included — and bundled entries
 * only fill the ids the target does not have yet, appended after the existing ones. A custom
 * model the user configured under Settings → Models therefore survives a re-install, and the
 * target's own ordering is preserved.
 */
export function mergeBundledModels(
  current: readonly UserModelEntry[],
  bundled: readonly UserModelEntry[],
): UserModelEntry[] {
  const byId = new Map<string, UserModelEntry>();
  for (const entry of current) byId.set(entry.id, entry);
  for (const entry of bundled) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  return Array.from(byId.values());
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
  return migrateLegacyDeepseekEntry(out);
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
